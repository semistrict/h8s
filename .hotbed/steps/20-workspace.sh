# hotbed: every-pull
corepack enable --install-directory "$HOTBED_BIN" pnpm
pnpm install --frozen-lockfile
(cd apps/web && node generate-routes.mjs)
cargo build --locked --manifest-path node/Cargo.toml
