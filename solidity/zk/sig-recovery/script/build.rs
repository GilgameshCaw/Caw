use std::env;
use std::path::{Path, PathBuf};

use sp1_build::{build_program_with_args, BuildArgs};

fn collect_remap(remaps: &mut Vec<(String, &'static str)>, path: &Path, to: &'static str) {
    let mut push = |p: &Path| {
        if let Some(s) = p.to_str() {
            if !s.is_empty() {
                remaps.push((s.to_owned(), to));
            }
        }
    };

    if let Ok(canon) = path.canonicalize() {
        push(&canon);
        if canon != path {
            push(path);
        }
    } else {
        push(path);
    }
}

fn non_empty_env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn main() {
    println!("cargo:rerun-if-env-changed=CARGO_HOME");
    println!("cargo:rerun-if-env-changed=RUSTUP_HOME");
    println!("cargo:rerun-if-env-changed=HOME");
    println!("cargo:rerun-if-env-changed=SP1_DOCKER");

    let mut remaps: Vec<(String, &'static str)> = Vec::new();

    let home = non_empty_env_path("HOME");

    // Remap HOME to /home-dir so ~/.sp1/toolchains/... and any remaining
    // home-relative paths are normalized.
    if let Some(ref h) = home {
        collect_remap(&mut remaps, h, "/home-dir");
    }

    // Remap RUSTUP_HOME (defaults to $HOME/.rustup) to /rustup-home.
    let rustup_home =
        non_empty_env_path("RUSTUP_HOME").or_else(|| home.as_ref().map(|h| h.join(".rustup")));
    if let Some(ref rh) = rustup_home {
        collect_remap(&mut remaps, rh, "/rustup-home");
    }

    // Remap CARGO_HOME (defaults to $HOME/.cargo) to /cargo-home.
    let cargo_home =
        non_empty_env_path("CARGO_HOME").or_else(|| home.as_ref().map(|h| h.join(".cargo")));
    if let Some(ref ch) = cargo_home {
        collect_remap(&mut remaps, ch, "/cargo-home");
    }

    // Remap workspace root (solidity/zk/sig-recovery) to a stable virtual path so
    // the compiled guest ELF and derived zkProgramVKey are independent of the
    // checkout directory.
    if let Some(manifest_dir) = non_empty_env_path("CARGO_MANIFEST_DIR") {
        let workspace_root = manifest_dir.parent().unwrap_or(manifest_dir.as_path());
        collect_remap(&mut remaps, workspace_root, "/caw-zk");
    }

    // rustc applies --remap-path-prefix with last-match-wins precedence, so
    // broader parent prefixes must be emitted before narrower child prefixes.
    // Sorting by (from.len(), from, to) ensures e.g. $HOME is always emitted
    // before $HOME/.cargo, $HOME/.rustup, and any checkout inside $HOME.
    remaps.sort_by(|a, b| (a.0.len(), &a.0, a.1).cmp(&(b.0.len(), &b.0, b.1)));
    remaps.dedup();

    let rustflags: Vec<String> = remaps
        .into_iter()
        .map(|(from, to)| format!("--remap-path-prefix={from}={to}"))
        .collect();

    let use_docker = matches!(
        env::var("SP1_DOCKER").as_deref(),
        Ok("1") | Ok("true") | Ok("TRUE")
    );

    let args = BuildArgs {
        docker: use_docker,
        rustflags,
        ..Default::default()
    };

    build_program_with_args("../program", args);
}
