//! `wheelchair-agent-panel`: a local, read-only SSR inbox.
//!
//! Usage:
//!   wheelchair-agent-panel [--port 3086] [--data-root PATH] [--token-file PATH] [--print-url]

use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use wca_panel::inbox::{resolve_data_root, resolve_inbox_root};
use wca_panel::{router, AppState};

const DEFAULT_PORT: u16 = 3086;
const TOKEN_BYTES: usize = 32;

const USAGE: &str = "\
Usage: wheelchair-agent-panel [options]

Options:
  --port <PORT>         listen on 127.0.0.1:<PORT> (default: 3086)
  --data-root <PATH>    data root (default: $WHEELCHAIR_AGENT_HOME or ~/.wheelchair-agent)
  --token-file <PATH>   token file (default: <data root>/panel-token)
  --print-url           print the authenticated URL after listening
  -h, --help            print this help
  -V, --version         print the version
";

#[derive(Debug, Clone)]
struct Args {
    port: u16,
    data_root: Option<PathBuf>,
    token_file: Option<PathBuf>,
    print_url: bool,
}

fn parse_args(mut args: impl Iterator<Item = String>) -> Result<Option<Args>, String> {
    let mut parsed = Args {
        port: DEFAULT_PORT,
        data_root: None,
        token_file: None,
        print_url: false,
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                print!("{USAGE}");
                return Ok(None);
            }
            "-V" | "--version" => {
                println!("wheelchair-agent-panel {}", env!("CARGO_PKG_VERSION"));
                return Ok(None);
            }
            "--print-url" => parsed.print_url = true,
            "--port" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--port requires a value".to_string())?;
                parsed.port = parse_port(&value)?;
            }
            "--data-root" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--data-root requires a value".to_string())?;
                parsed.data_root = Some(PathBuf::from(value));
            }
            "--token-file" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--token-file requires a value".to_string())?;
                parsed.token_file = Some(PathBuf::from(value));
            }
            other if other.starts_with("--port=") => {
                parsed.port = parse_port(&other["--port=".len()..])?;
            }
            other if other.starts_with("--data-root=") => {
                parsed.data_root = Some(PathBuf::from(&other["--data-root=".len()..]));
            }
            other if other.starts_with("--token-file=") => {
                parsed.token_file = Some(PathBuf::from(&other["--token-file=".len()..]));
            }
            other => return Err(format!("unknown argument {other:?}\n\n{USAGE}")),
        }
    }
    Ok(Some(parsed))
}

fn parse_port(value: &str) -> Result<u16, String> {
    let port: u16 = value
        .parse()
        .map_err(|_| format!("invalid --port {value:?}: expected 0-65535"))?;
    Ok(port)
}

/// A fresh random bearer token on every start. 32 bytes = 64 hex chars.
fn generate_token() -> io::Result<String> {
    let mut bytes = [0u8; TOKEN_BYTES];
    getrandom::getrandom(&mut bytes)
        .map_err(|error| io::Error::other(format!("cannot generate a token: {error}")))?;
    Ok(hex::encode(bytes))
}

/// Write the token atomically with mode 0600. The old token file is replaced
/// on every start, which invalidates old URLs and cookies.
fn write_token_file(path: &Path, token: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("panel-token");
    let temporary = path.with_file_name(format!(".{name}.tmp-{}", std::process::id()));

    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let write_result = (|| -> io::Result<()> {
        file.write_all(token.as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()
    })();
    drop(file);
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(())
}

async fn serve(args: Args) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let data_root = resolve_data_root(args.data_root.clone())?;
    let inbox_root = resolve_inbox_root(args.data_root.clone())?;
    let token_file = args
        .token_file
        .clone()
        .unwrap_or_else(|| data_root.join("panel-token"));
    // Bind before rotating the token: a second instance that loses the port
    // must not invalidate the token file of the instance already serving.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", args.port)).await?;
    let authority = listener.local_addr()?.to_string();
    let token = generate_token()?;
    write_token_file(&token_file, &token)?;
    let url = format!("http://{authority}/?token={token}");
    let state = AppState::new(
        token,
        data_root.clone(),
        inbox_root.clone(),
        authority.clone(),
    );
    eprintln!(
        "[panel] listening on http://{authority} (inbox: {}, token file: {})",
        inbox_root.display(),
        token_file.display()
    );
    if args.print_url {
        println!("{url}");
    }
    axum::serve(listener, router(state)).await?;
    Ok(())
}

fn run() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let Some(args) = parse_args(env::args().skip(1)).map_err(io::Error::other)? else {
        return Ok(());
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(serve(args))
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("wheelchair-agent-panel: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Result<Option<Args>, String> {
        parse_args(values.iter().map(|value| (*value).to_string()))
    }

    #[test]
    fn parses_defaults_and_values() {
        let parsed = args(&[]).unwrap().unwrap();
        assert_eq!(parsed.port, DEFAULT_PORT);
        assert!(!parsed.print_url);

        let parsed = args(&["--port", "0", "--data-root=/tmp/root", "--print-url"])
            .unwrap()
            .unwrap();
        assert_eq!(parsed.port, 0);
        assert_eq!(parsed.data_root.unwrap(), PathBuf::from("/tmp/root"));
        assert!(parsed.print_url);
    }

    #[test]
    fn rejects_unknown_and_bad_ports() {
        assert!(args(&["--nope"]).is_err());
        assert!(args(&["--port", "abc"]).is_err());
        assert!(args(&["--port", "70000"]).is_err());
        assert!(args(&["--port"]).is_err());
    }

    #[test]
    fn token_file_is_0600_and_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("panel-token");
        write_token_file(&path, "first").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "first\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        write_token_file(&path, "second").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second\n");
        assert!(!fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .any(|entry| entry.file_name().to_string_lossy().contains(".tmp-")));
    }

    #[test]
    fn tokens_are_64_hex_chars_and_fresh() {
        let first = generate_token().unwrap();
        let second = generate_token().unwrap();
        assert_eq!(first.len(), TOKEN_BYTES * 2);
        assert!(first.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(first, second);
    }
}
