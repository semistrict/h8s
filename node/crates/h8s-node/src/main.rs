use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::env;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_LINES: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkloadSpec {
    id: String,
    service: String,
    version: String,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: HashMap<String, String>,
    port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RouteTarget {
    id: String,
    service: String,
    version: String,
    region_id: String,
    node_id: String,
    address: String,
    weight: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum NodeCommand {
    StartWorkload {
        #[serde(rename = "requestId")]
        request_id: String,
        spec: WorkloadSpec,
    },
    StopWorkload {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "workloadId")]
        workload_id: String,
    },
    FetchLogs {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "workloadId")]
        workload_id: String,
        #[serde(default = "default_tail")]
        tail: usize,
    },
    SetRoutes {
        #[serde(rename = "requestId")]
        request_id: String,
        service: String,
        targets: Vec<RouteTarget>,
    },
    Status {
        #[serde(rename = "requestId")]
        request_id: String,
    },
    Shutdown,
}

fn default_tail() -> usize {
    100
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkloadStatus {
    id: String,
    service: String,
    version: String,
    port: u16,
    status: String,
    pid: Option<u32>,
    restarts: u32,
    started_at: u64,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum NodeEvent {
    Hello {
        #[serde(rename = "nodeId")]
        node_id: String,
        #[serde(rename = "regionId")]
        region_id: String,
        provider: String,
        ip: String,
        role: String,
        workloads: Vec<WorkloadStatus>,
    },
    CommandResult {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "nodeId")]
        node_id: String,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        logs: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        workloads: Option<Vec<WorkloadStatus>>,
    },
}

struct ManagedWorkload {
    spec: WorkloadSpec,
    child: Option<Child>,
    status: String,
    pid: Option<u32>,
    restarts: u32,
    started_at: u64,
    logs: Arc<Mutex<VecDeque<String>>>,
}

struct Supervisor {
    node_id: String,
    workloads: HashMap<String, ManagedWorkload>,
    routes: Arc<Mutex<Vec<RouteTarget>>>,
}

impl Supervisor {
    fn new(node_id: String, routes: Arc<Mutex<Vec<RouteTarget>>>) -> Self {
        Self {
            node_id,
            workloads: HashMap::new(),
            routes,
        }
    }

    fn statuses(&mut self) -> Vec<WorkloadStatus> {
        let mut out = Vec::new();
        for w in self.workloads.values_mut() {
            if let Some(child) = w.child.as_mut() {
                if let Ok(Some(_)) = child.try_wait() {
                    w.status = "crashed".to_string();
                    w.pid = None;
                }
            }
            out.push(WorkloadStatus {
                id: w.spec.id.clone(),
                service: w.spec.service.clone(),
                version: w.spec.version.clone(),
                port: w.spec.port,
                status: w.status.clone(),
                pid: w.pid,
                restarts: w.restarts,
                started_at: w.started_at,
            });
        }
        out
    }

    fn start_workload(&mut self, spec: WorkloadSpec) -> Result<Vec<WorkloadStatus>, String> {
        if let Some(existing) = self.workloads.get_mut(&spec.id) {
            if let Some(mut child) = existing.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }

        let mut cmd = Command::new(&spec.command);
        cmd.args(&spec.args)
            .env("PORT", spec.port.to_string())
            .env("APP_VERSION", &spec.version)
            .env("SERVICE_NAME", &spec.service)
            .env("H8S_NODE_ID", &self.node_id)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn {}: {e}", spec.command))?;
        let pid = child.id();
        let logs = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_LOG_LINES)));

        if let Some(stdout) = child.stdout.take() {
            spawn_log_reader(stdout, logs.clone());
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_log_reader(stderr, logs.clone());
        }

        let entry = ManagedWorkload {
            spec: spec.clone(),
            child: Some(child),
            status: "running".to_string(),
            pid: Some(pid),
            restarts: 0,
            started_at: now_ms(),
            logs,
        };
        self.workloads.insert(spec.id, entry);
        Ok(self.statuses())
    }

    fn stop_workload(&mut self, workload_id: &str) -> Result<Vec<WorkloadStatus>, String> {
        if let Some(existing) = self.workloads.get_mut(workload_id) {
            if let Some(mut child) = existing.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
            existing.status = "stopped".to_string();
            existing.pid = None;
        }
        Ok(self.statuses())
    }

    fn fetch_logs(&self, workload_id: &str, tail: usize) -> Vec<String> {
        let Some(entry) = self.workloads.get(workload_id) else {
            return Vec::new();
        };
        let guard = entry.logs.lock().expect("logs mutex");
        let skip = guard.len().saturating_sub(tail);
        guard.iter().skip(skip).cloned().collect()
    }

    fn set_routes(&self, targets: Vec<RouteTarget>) {
        let mut guard = self.routes.lock().expect("routes mutex");
        *guard = targets;
    }

    fn stop_all(&mut self) {
        for w in self.workloads.values_mut() {
            if let Some(mut child) = w.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn spawn_log_reader<R: Read + Send + 'static>(reader: R, logs: Arc<Mutex<VecDeque<String>>>) {
    std::thread::spawn(move || {
        let buf = BufReader::new(reader);
        for line in buf.lines().flatten() {
            let mut guard = logs.lock().expect("logs mutex");
            if guard.len() >= MAX_LOG_LINES {
                guard.pop_front();
            }
            guard.push_back(line);
        }
    });
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn http_request(host: &str, method: &str, path: &str, body: Option<&str>) -> Result<String, String> {
    let mut stream = TcpStream::connect(host).map_err(|e| format!("connect {host}: {e}"))?;
    let payload = body.unwrap_or("");
    let req = if body.is_some() {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: rewind\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
            payload.len()
        )
    } else {
        format!("{method} {path} HTTP/1.1\r\nHost: rewind\r\nConnection: close\r\n\r\n")
    };
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write {path}: {e}"))?;
    let _ = stream.flush();

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("read {path}: {e}"))?;
    let text = String::from_utf8_lossy(&raw);
    if let Some((_, body_part)) = text.split_once("\r\n\r\n") {
        Ok(body_part.to_string())
    } else {
        Ok(String::new())
    }
}

fn start_proxy_server(port: u16, routes: Arc<Mutex<Vec<RouteTarget>>>) {
    let listener = TcpListener::bind(format!("0.0.0.0:{port}")).expect("bind proxy listener");
    let rr = Arc::new(AtomicUsize::new(0));
    std::thread::spawn(move || {
        for incoming in listener.incoming().flatten() {
            let routes = routes.clone();
            let rr = rr.clone();
            std::thread::spawn(move || handle_proxy_conn(incoming, routes, rr));
        }
    });
}

fn gcd(mut a: u32, mut b: u32) -> u32 {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a
}

fn handle_proxy_conn(
    mut client: TcpStream,
    routes: Arc<Mutex<Vec<RouteTarget>>>,
    rr: Arc<AtomicUsize>,
) {
    let mut reader = BufReader::new(match client.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).is_err() || req_line.is_empty() {
        return;
    }
    let path = req_line.split_whitespace().nth(1).unwrap_or("/");

    let chosen = {
        let guard = routes.lock().expect("routes mutex");
        let active: Vec<&RouteTarget> = guard.iter().filter(|t| t.weight > 0).collect();
        let divisor = active
            .iter()
            .fold(0u32, |acc, t| gcd(acc, t.weight))
            .max(1);
        let total: u32 = active.iter().map(|t| t.weight / divisor).sum();
        if total == 0 {
            None
        } else {
            let pick = (rr.fetch_add(1, Ordering::Relaxed) as u32) % total;
            let mut acc = 0u32;
            let mut selected = active[0].clone();
            for t in active {
                acc += t.weight / divisor;
                if pick < acc {
                    selected = t.clone();
                    break;
                }
            }
            Some(selected)
        }
    };

    let Some(target) = chosen else {
        let resp = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 16\r\nConnection: close\r\n\r\nno active routes";
        let _ = client.write_all(resp.as_bytes());
        return;
    };

    let addr = target
        .address
        .trim_start_matches("http://")
        .trim_start_matches("https://");

    match TcpStream::connect(addr) {
        Ok(mut upstream) => {
            let forward = format!(
                "GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
            );
            if upstream.write_all(forward.as_bytes()).is_ok() {
                let mut buf = Vec::new();
                if upstream.read_to_end(&mut buf).is_ok() {
                    let _ = client.write_all(&buf);
                    return;
                }
            }
            let resp = "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 14\r\nConnection: close\r\n\r\nupstream error";
            let _ = client.write_all(resp.as_bytes());
        }
        Err(_) => {
            let resp = "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 16\r\nConnection: close\r\n\r\nconnect refused!";
            let _ = client.write_all(resp.as_bytes());
        }
    }
}

#[derive(Debug, Deserialize)]
struct RewindMeta {
    node: String,
    ip: String,
}

fn main() {
    let transport = env::var("H8S_TRANSPORT").unwrap_or_else(|_| "rewind".to_string());
    let region_id = env::var("H8S_REGION_ID").unwrap_or_else(|_| "rewind:us-east".to_string());
    let provider = env::var("H8S_PROVIDER").unwrap_or_else(|_| "rewind".to_string());
    let role = env::var("H8S_ROLE").unwrap_or_else(|_| "worker".to_string());
    let rewind_host = env::var("H8S_REWIND_HOST").unwrap_or_else(|_| "10.0.0.254:80".to_string());

    let (node_id, ip) = if transport == "rewind" {
        let meta_raw = http_request(&rewind_host, "GET", "/meta", None)
            .expect("fetch http://rewind/meta");
        let meta: RewindMeta =
            serde_json::from_str(&meta_raw).expect("parse rewind /meta JSON");
        (meta.node, meta.ip)
    } else {
        (
            env::var("H8S_NODE_ID").unwrap_or_else(|_| "node-1".to_string()),
            env::var("H8S_NODE_IP").unwrap_or_else(|_| "127.0.0.1".to_string()),
        )
    };

    let routes = Arc::new(Mutex::new(Vec::<RouteTarget>::new()));
    if role == "proxy" {
        let proxy_port: u16 = env::var("H8S_PROXY_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(8080);
        start_proxy_server(proxy_port, routes.clone());
        eprintln!("[h8s-node] proxy listening on 0.0.0.0:{proxy_port}");
    }

    let mut supervisor = Supervisor::new(node_id.clone(), routes);

    // Send hello event.
    let hello = NodeEvent::Hello {
        node_id: node_id.clone(),
        region_id: region_id.clone(),
        provider,
        ip,
        role: role.clone(),
        workloads: supervisor.statuses(),
    };
    let hello_json = serde_json::to_string(&hello).expect("serialize hello");
    if transport == "rewind" {
        http_request(&rewind_host, "POST", "/signal/h8s", Some(&hello_json))
            .expect("send hello signal");
    }
    eprintln!("[h8s-node] online node={node_id} region={region_id} role={role} transport={transport}");

    // Command loop via deterministic Rewind barrier.
    loop {
        let body = match http_request(&rewind_host, "GET", "/barrier/cmd", None) {
            Ok(b) => b,
            Err(err) => {
                eprintln!("[h8s-node] barrier error: {err}");
                std::thread::sleep(std::time::Duration::from_millis(20));
                continue;
            }
        };

        let trimmed = body.trim();
        if trimmed.is_empty() {
            continue;
        }

        let cmd: NodeCommand = match serde_json::from_str(trimmed) {
            Ok(c) => c,
            Err(err) => {
                eprintln!("[h8s-node] invalid command '{trimmed}': {err}");
                continue;
            }
        };

        let result_event = match cmd {
            NodeCommand::Shutdown => {
                supervisor.stop_all();
                break;
            }
            NodeCommand::StartWorkload { request_id, spec } => match supervisor.start_workload(spec) {
                Ok(workloads) => NodeEvent::CommandResult {
                    request_id,
                    node_id: node_id.clone(),
                    ok: true,
                    error: None,
                    logs: None,
                    workloads: Some(workloads),
                },
                Err(error) => NodeEvent::CommandResult {
                    request_id,
                    node_id: node_id.clone(),
                    ok: false,
                    error: Some(error),
                    logs: None,
                    workloads: None,
                },
            },
            NodeCommand::StopWorkload {
                request_id,
                workload_id,
            } => match supervisor.stop_workload(&workload_id) {
                Ok(workloads) => NodeEvent::CommandResult {
                    request_id,
                    node_id: node_id.clone(),
                    ok: true,
                    error: None,
                    logs: None,
                    workloads: Some(workloads),
                },
                Err(error) => NodeEvent::CommandResult {
                    request_id,
                    node_id: node_id.clone(),
                    ok: false,
                    error: Some(error),
                    logs: None,
                    workloads: None,
                },
            },
            NodeCommand::FetchLogs {
                request_id,
                workload_id,
                tail,
            } => NodeEvent::CommandResult {
                request_id,
                node_id: node_id.clone(),
                ok: true,
                error: None,
                logs: Some(supervisor.fetch_logs(&workload_id, tail)),
                workloads: None,
            },
            NodeCommand::SetRoutes {
                request_id,
                targets,
                ..
            } => {
                supervisor.set_routes(targets);
                NodeEvent::CommandResult {
                    request_id,
                    node_id: node_id.clone(),
                    ok: true,
                    error: None,
                    logs: None,
                    workloads: None,
                }
            }
            NodeCommand::Status { request_id } => NodeEvent::CommandResult {
                request_id,
                node_id: node_id.clone(),
                ok: true,
                error: None,
                logs: None,
                workloads: Some(supervisor.statuses()),
            },
        };

        let result_json = serde_json::to_string(&result_event).expect("serialize result");
        let _ = http_request(&rewind_host, "POST", "/signal/h8s", Some(&result_json));
    }
}
