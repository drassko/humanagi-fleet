#!/usr/bin/env bash
# install.sh — Idempotent installer for the Edge Comms Agent on Jetson Orin NX.
# Run as root from inside the edge_comms_agent directory:
#   sudo bash install.sh
#
# Phase 2 requires the nav stack gRPC bridge service to be running first.
# See the "Prerequisites" section at the bottom for the full install order.
#
# Typical workflow:
#   1. Install the nav bridge service (see Prerequisites below)
#   2. Copy the edge_comms_agent/ folder to the robot
#   3. cd edge_comms_agent && sudo bash install.sh
#   4. Edit agent.env (ROBOT_ID, ROBOT_API_KEY, INGEST_GRPC_ADDR, API_GATEWAY_ADDR, ...)
#   5. sudo systemctl start edge_comms_agent
#
# By default INSTALL_DIR is the directory containing this script, so no
# file copying happens. To install to a separate location:
#   sudo INSTALL_DIR=/some/other/path bash install.sh
#
# Code-only update on a robot with no internet access:
#   sudo bash install.sh --skip-venv      (or: sudo SKIP_VENV=1 bash install.sh)
# Every other step is local, so this re-syncs code, regenerates stubs and
# reinstalls the unit without touching PyPI. Only safe when requirements.txt
# is unchanged — see usage() below.
#
# All state lives under INSTALL_DIR — the only files outside it are the systemd unit
# and the nav bridge service (installed separately from go2w_edge_navigation).
set -euo pipefail

# --- Configuration ---
# SCRIPT_DIR must be resolved before INSTALL_DIR so it can serve as the default.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_USER="${SERVICE_USER:-unitree}"
INSTALL_DIR="${INSTALL_DIR:-$SCRIPT_DIR}"
SYSTEMD_DIR="/etc/systemd/system"
# The nav stack's own unit (go2w_edge_navigation: edge_navigation/bringup/
# edge_navigator.service) — serves RobotNavigator on 127.0.0.1:50052.
NAV_BRIDGE_SERVICE="edge_navigator"
# TLS material lives outside INSTALL_DIR so a source re-sync never clobbers it.
# Matches the paths in agent.env (TLS_CA_CERT / PLATFORM_TLS_CERT / PLATFORM_TLS_KEY).
CERT_DIR="${CERT_DIR:-/etc/edge-comms}"
# Skip venv creation / pip install. Settable via env (for automation) or --skip-venv.
SKIP_VENV="${SKIP_VENV:-0}"

# --- Helpers ---
info()  { echo "[install.sh] INFO  $*"; }
warn()  { echo "[install.sh] WARN  $*" >&2; }
error() { echo "[install.sh] ERROR $*" >&2; exit 1; }

require_root() {
    [[ "$(id -u)" -eq 0 ]] || error "This script must be run as root (sudo bash install.sh)"
}

usage() {
    cat <<'EOF'
Usage: sudo bash install.sh [--skip-venv] [--help]

  --skip-venv   Leave the existing venv untouched: no `python3 -m venv`, no pip.
                Use for code-only updates and on robots with no internet access
                (the pip steps are the only part of this script that needs the
                network). Requires an existing venv at $INSTALL_DIR/venv, and
                assumes requirements.txt has not changed since it was built —
                if it has, run without the flag while online.
  --help, -h    Show this message.

Environment overrides (all optional):
  SKIP_VENV=1      Same as --skip-venv, for non-interactive automation.
  INSTALL_DIR=...  Install target (default: the directory holding this script).
  SERVICE_USER=... Service account (default: unitree).
  CERT_DIR=...     TLS material location (default: /etc/edge-comms).
EOF
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --skip-venv) SKIP_VENV=1 ;;
            -h|--help)   usage; exit 0 ;;
            *)           usage >&2; error "Unknown argument: $1" ;;
        esac
        shift
    done
}

# --- 1. Copy source files (skipped when running from inside INSTALL_DIR) ---
copy_source() {
    if [[ "$SCRIPT_DIR" -ef "$INSTALL_DIR" ]]; then
        info "Source and install directory are the same — skipping copy."
        chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
        return
    fi
    info "Copying source to $INSTALL_DIR ..."
    mkdir -p "$INSTALL_DIR"
    rsync -a --delete \
        --exclude='.git' \
        --exclude='__pycache__' \
        --exclude='*.pyc' \
        --exclude='generated/*.py' \
        --exclude='venv/' \
        --exclude='agent.env' \
        "$SCRIPT_DIR/" "$INSTALL_DIR/"
    chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
    info "Source copied."
}

# --- 2. Create venv and install dependencies ---
system_pyver() { python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])'; }

# True when $INSTALL_DIR/venv is usable with THIS machine's python3. A venv copied
# from another robot (the Go2-W's 3.8 one onto the A2-W's 3.10) still has a
# working bin/python3 — it is a symlink to whatever /usr/bin/python3 is here — but
# its packages sit in lib/python3.8/site-packages, which 3.10 never reads, so the
# agent dies on `import grpc`. Checking the site-packages dir catches exactly that.
venv_matches_system() {
    [[ -x "$INSTALL_DIR/venv/bin/python3" ]] && \
        [[ -d "$INSTALL_DIR/venv/lib/python$(system_pyver)/site-packages" ]]
}

setup_venv() {
    # --skip-venv / SKIP_VENV=1 — the pip calls below are the only network
    # dependency in this script, so skipping them makes the whole run offline-safe.
    if [[ "$SKIP_VENV" == "1" ]]; then
        venv_matches_system || \
            error "--skip-venv given but no usable venv at $INSTALL_DIR/venv (missing, or built for another Python) — run without the flag (needs internet)"
        info "Skipping venv setup — reusing existing venv at $INSTALL_DIR/venv."
        return
    fi

    info "Setting up Python venv at $INSTALL_DIR/venv ..."
    if [[ -d "$INSTALL_DIR/venv" ]] && ! venv_matches_system; then
        warn "Existing venv at $INSTALL_DIR/venv was built for another Python (system python3 is $(system_pyver)) — recreating it."
        rm -rf "$INSTALL_DIR/venv"
    fi
    if [[ ! -d "$INSTALL_DIR/venv" ]]; then
        # No --system-site-packages: the robot's system Python is never a
        # dependency source (A2-W NX rule: no pip into, or reliance on, it).
        python3 -m venv "$INSTALL_DIR/venv"
    fi

    # Upgrade pip before installing packages.
    # Old distro pips (Ubuntu 20.04's ~20.0) cannot recognise manylinux_2_17_aarch64
    # wheel tags — they fall back to source compilation and fail. pip ≥ 20.3 is
    # required; upgrading to latest is safe and avoids the compile-from-source path.
    info "Upgrading pip ..."
    "$INSTALL_DIR/venv/bin/pip" install --upgrade pip

    # --prefer-binary ensures pip picks a pre-built wheel over a source dist
    # even if the wheel is not the absolute newest match in the index.
    "$INSTALL_DIR/venv/bin/pip" install --prefer-binary -r "$INSTALL_DIR/requirements.txt"
    info "Dependencies installed."
}

# --- 3. Generate gRPC stubs ---
generate_stubs() {
    info "Generating gRPC stubs ..."
    PYTHON="$INSTALL_DIR/venv/bin/python3" bash "$INSTALL_DIR/generate_proto.sh"
    chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/generated"
    info "Stubs generated."
}

# --- 4. Create queue and missions directories ---
create_queue_dirs() {
    info "Creating queue directories under $INSTALL_DIR/queue ..."
    for subdir in pending uploading done failed rejected .state; do
        mkdir -p "$INSTALL_DIR/queue/$subdir"
    done
    chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/queue"
    info "Queue directories ready."

    info "Creating missions directory at $INSTALL_DIR/missions ..."
    mkdir -p "$INSTALL_DIR/missions"
    chown "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/missions"
    info "Missions directory ready."
}

# --- 5. Fix paths in env file ---
install_env() {
    local env_file="$INSTALL_DIR/agent.env"
    [[ -f "$env_file" ]] || error "agent.env not found at $env_file"

    # Always substitute __INSTALL_DIR__ with the real path so the queue and
    # missions directories point to the actual install location.
    # Safe to re-run — only replaces the placeholder, not live secrets.
    sed -i "s|__INSTALL_DIR__|$INSTALL_DIR|g" "$env_file"
    chmod 600 "$env_file"
    chown root:root "$env_file"
    info "Paths fixed in $env_file"
    warn "Edit $env_file before starting the service (set ROBOT_ID, ROBOT_API_KEY, API_GATEWAY_ADDR, INGEST_GRPC_ADDR)"
}

# --- 5c. Robot secret (MULTI_ROBOT_PLAN.md §6.1) ---
# This robot's own identity secret. The platform pins its sha256 on first
# connection; another secret under the same ROBOT_ID is refused. Generated ONLY
# IF ABSENT, so reinstalling/updating keeps the robot's identity. Deleting it
# means the platform operator must "Reset identity" for this robot.
provision_robot_secret() {
    local secret_file="${ROBOT_SECRET_FILE:-$CERT_DIR/robot_secret}"
    if [[ -s "$secret_file" ]]; then
        info "Robot secret present at $secret_file — kept (identity unchanged)."
    else
        info "Generating robot secret at $secret_file ..."
        mkdir -p "$(dirname "$secret_file")"
        ( umask 077 && head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$secret_file" )
        info "Robot secret created (first connection will pin it on the platform)."
    fi
    chown "$SERVICE_USER:$SERVICE_USER" "$secret_file"
    chmod 600 "$secret_file"
}

# --- 5b. Create the TLS cert directory (certs are copied in separately) ---
provision_cert_dir() {
    info "Ensuring TLS cert directory $CERT_DIR ..."
    mkdir -p "$CERT_DIR"
    # Readable by the agent user; key perms tightened if/when the key is present.
    chown "$SERVICE_USER:$SERVICE_USER" "$CERT_DIR"
    chmod 750 "$CERT_DIR"
    if [[ -f "$CERT_DIR/edge.key" ]]; then
        chown "$SERVICE_USER:$SERVICE_USER" "$CERT_DIR/edge.key"
        chmod 600 "$CERT_DIR/edge.key"
        info "edge.key found — permissions tightened (600)."
    else
        warn "No certs in $CERT_DIR yet — copy ca.crt, edge.crt, edge.key there (see Next steps)."
    fi
}

# --- 6. Install systemd unit ---
install_systemd() {
    info "Installing systemd unit ..."
    sed \
        -e "s|/opt/edge_comms_agent|$INSTALL_DIR|g" \
        -e "s|^User=.*|User=$SERVICE_USER|" \
        "$INSTALL_DIR/edge_comms_agent.service" \
        > "$SYSTEMD_DIR/edge_comms_agent.service"
    systemctl daemon-reload
    systemctl enable edge_comms_agent
    info "Systemd unit enabled."
}

# --- 7. Check nav bridge service dependency ---
check_nav_bridge() {
    if systemctl is-enabled "$NAV_BRIDGE_SERVICE" &>/dev/null; then
        info "Nav bridge service '$NAV_BRIDGE_SERVICE' is enabled — OK."
    else
        warn "Nav bridge service '$NAV_BRIDGE_SERVICE' is NOT installed or not enabled."
        warn "The agent will start but Phase 2 (control channel) will not work until it is."
        warn "Install it from go2w_edge_navigation/edge_navigation/bringup/edge_navigator.service"
    fi
}

# --- Main ---
parse_args "$@"
require_root

copy_source
setup_venv
generate_stubs
create_queue_dirs
install_env
provision_cert_dir
provision_robot_secret
install_systemd
check_nav_bridge

# Final ownership pass — ensures files created by root (venv, stubs) are owned by SERVICE_USER
chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
# agent.env must stay root-owned so unprivileged processes cannot read credentials
chown root:root "$INSTALL_DIR/agent.env"

echo ""
echo "================================================================"
echo " Edge Comms Agent installed to: $INSTALL_DIR"
echo ""
echo " Prerequisites (Phase 2 control channel):"
echo "   The nav stack (edge_navigator.service) must be installed and running."
echo "   It is installed from go2w_edge_navigation — see its"
echo "   edge_navigation/bringup/SERVICE_BRINGUP.md (\"Auto-start on Boot\")."
echo ""
echo " Next steps:"
echo "   1. Edit $INSTALL_DIR/agent.env"
echo "      Required: ROBOT_ID, ROBOT_API_KEY, INGEST_GRPC_ADDR, API_GATEWAY_ADDR"
echo "      Phase 2:  NAV_GRPC_ADDR (default 127.0.0.1:50052),"
echo "                PLATFORM_GRPC_ADDR, MISSIONS_DIR"
echo "   2. Provision TLS certs (REQUIRED — TLS is on by default in agent.env):"
echo "        On the platform host, generate the cert set once:"
echo "          cd config/tls && ./gen-certs.sh"
echo "        Then copy the CA + this robot's edge cert/key into $CERT_DIR:"
echo "          scp config/tls/ca.crt config/tls/edge.crt config/tls/edge.key \\"
echo "              $SERVICE_USER@<robot-ip>:/tmp/"
echo "          # on the robot:"
echo "          sudo mv /tmp/{ca.crt,edge.crt,edge.key} $CERT_DIR/"
echo "          sudo chown $SERVICE_USER:$SERVICE_USER $CERT_DIR/*"
echo "          sudo chmod 600 $CERT_DIR/edge.key"
echo "        (To run fully plaintext instead, set TLS_ENABLED=false and clear"
echo "         PLATFORM_TLS_CERT/PLATFORM_TLS_KEY in agent.env.)"
echo "   3. sudo systemctl start edge_comms_agent"
echo "   4. sudo journalctl -u edge_comms_agent -f"
echo ""
echo " To update later (code/proto only, no internet needed):"
echo "   # re-sync the source, then:"
echo "   sudo bash install.sh --skip-venv && sudo systemctl restart edge_comms_agent"
echo "   (drop --skip-venv whenever requirements.txt changes — that run needs PyPI.)"
echo ""
echo " Service startup order:"
echo "   1. edge_navigator              (nav stack, loopback:50052)"
echo "   2. edge_comms_agent            (this service, wlan0:50051)"
echo ""
echo " To uninstall:"
echo "   sudo systemctl stop edge_comms_agent"
echo "   sudo systemctl disable edge_comms_agent"
echo "   sudo rm $SYSTEMD_DIR/edge_comms_agent.service"
echo "   sudo systemctl daemon-reload"
echo "   sudo rm -rf $INSTALL_DIR"
echo "================================================================"
