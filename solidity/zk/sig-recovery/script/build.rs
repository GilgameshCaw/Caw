use std::env;
use std::path::PathBuf;

use sp1_build::{build_program_with_args, BuildArgs};

fn push_remap(rustflags: &mut Vec<String>, from: &std::path::Path, to: &str) {
    if let Some(s) = from.to_str() {
        if !s.is_empty() {
            rustflags.push(format!("--remap-path-prefix={s}={to}"));
        }
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=CARGO_HOME");
    println!("cargo:rerun-if-env-changed=RUSTUP_HOME");
    println!("cargo:rerun-if-env-changed=HOME");
    println!("cargo:rerun-if-env-changed=SP1_DOCKER");

    let mut rustflags = Vec::new();

    // Remap workspace root (solidity/zk/sig-recovery) to a stable virtual path so
    // the compiled guest ELF and derived zkProgramVKey are independent of the
    // checkout directory.
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
    let workspace_root = manifest_dir.parent().unwrap_or(manifest_dir.as_path());
    if let Ok(canon) = workspace_root.canonicalize() {
        push_remap(&mut rustflags, &canon, "/caw-zk");
        if canon != workspace_root {
            push_remap(&mut rustflags, workspace_root, "/caw-zk");
        }
    } else {
        push_remap(&mut rustflags, workspace_root, "/caw-zk");
    }

    let home = env::var_os("HOME").map(PathBuf::from);

    // Remap CARGO_HOME (defaults to $HOME/.cargo) before HOME so crate registry
    // paths map deterministically to /cargo-home.
    let cargo_home = env::var_os("CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".cargo")));
    if let Some(ref ch) = cargo_home {
        if let Ok(canon) = ch.canonicalize() {
            push_remap(&mut rustflags, &canon, "/cargo-home");
            if canon != *ch {
                push_remap(&mut rustflags, ch, "/cargo-home");
            }
        } else {
            push_remap(&mut rustflags, ch, "/cargo-home");
        }
    }

    // Remap RUSTUP_HOME if set (or $HOME/.rustup) to /rustup-home.
    let rustup_home = env::var_os("RUSTUP_HOME")
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".rustup")));
    if let Some(ref rh) = rustup_home {
        if let Ok(canon) = rh.canonicalize() {
            push_remap(&mut rustflags, &canon, "/rustup-home");
            if canon != *rh {
                push_remap(&mut rustflags, rh, "/rustup-home");
            }
        } else {
            push_remap(&mut rustflags, rh, "/rustup-home");
        }
    }

    // Remap HOME last so ~/.sp1/toolchains/... and any remaining home-relative
    // paths map to /home-dir without shadowing CARGO_HOME or RUSTUP_HOME.
    if let Some(ref h) = home {
        if let Ok(canon) = h.canonicalize() {
            push_remap(&mut rustflags, &canon, "/home-dir");
            if canon != *h {
                push_remap(&mut rustflags, h, "/home-dir");
            }
        } else {
            push_remap(&mut rustflags, h, "/home-dir");
        }
    }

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
