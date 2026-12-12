use std::env;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};

static REQ_COUNTER: AtomicU64 = AtomicU64::new(0);

fn main() {
    let port: u16 = env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8080);
    let version = env::var("APP_VERSION").unwrap_or_else(|_| "v1".to_string());
    let service = env::var("SERVICE_NAME").unwrap_or_else(|_| "api".to_string());
    let node_id = env::var("H8S_NODE_ID").unwrap_or_else(|_| "unknown".to_string());
    let error_rate_pct: u64 = env::var("ERROR_RATE_PCT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let bug_log = env::var("BUG_LOG")
        .unwrap_or_else(|_| "ERROR: panic in checkout handler: nil pointer dereference".to_string());

    let addr = format!("0.0.0.0:{port}");
    let listener = TcpListener::bind(&addr).expect("bind demo-app listener");
    println!(
        "INFO startup service={service} version={version} node={node_id} listen={addr} error_rate_pct={error_rate_pct}"
    );
    let _ = std::io::stdout().flush();

    for stream in listener.incoming().flatten() {
        let version = version.clone();
        let service = service.clone();
        let node_id = node_id.clone();
        let bug_log = bug_log.clone();
        std::thread::spawn(move || {
            handle_client(stream, &service, &version, &node_id, error_rate_pct, &bug_log);
        });
    }
}

fn handle_client(
    mut stream: TcpStream,
    service: &str,
    version: &str,
    node_id: &str,
    error_rate_pct: u64,
    bug_log: &str,
) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).is_err() {
        return;
    }
    let path = req_line.split_whitespace().nth(1).unwrap_or("/");
    let seq = REQ_COUNTER.fetch_add(1, Ordering::Relaxed);

    let fail = error_rate_pct > 0 && ((seq * 100) % 100 < error_rate_pct || (seq % (100 / error_rate_pct.max(1)).max(1)) == 0);

    let (status_line, status_code, body) = if path == "/healthz" {
        ("200 OK", 200, format!("{{\"ok\":true,\"version\":\"{version}\"}}"))
    } else if fail {
        println!(
            "ERROR HTTP GET {path} status=500 version={version} node={node_id} seq={seq} msg=\"{bug_log}\""
        );
        let _ = std::io::stdout().flush();
        (
            "500 Internal Server Error",
            500,
            format!("{{\"ok\":false,\"service\":\"{service}\",\"version\":\"{version}\",\"node\":\"{node_id}\",\"error\":\"internal_error\"}}"),
        )
    } else {
        println!(
            "INFO HTTP GET {path} status=200 version={version} node={node_id} seq={seq}"
        );
        let _ = std::io::stdout().flush();
        (
            "200 OK",
            200,
            format!("{{\"ok\":true,\"service\":\"{service}\",\"version\":\"{version}\",\"node\":\"{node_id}\"}}"),
        )
    };

    let response = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nX-H8s-Version: {version}\r\nX-H8s-Node: {node_id}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
    let _ = status_code;
}
