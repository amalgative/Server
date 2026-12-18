#!/usr/bin/env node
/**
 * Pure-Node Linux `.deb` package builder and `.rpm` spec generator for Amalgative Server.
 *
 * Reads `dist/server/amalgative-server-<ver>-linux-<x64|arm64>.zip` and writes:
 *   - `dist/server/amalgative-server_<ver>_amd64.deb` (and `_arm64.deb`)
 *   - `dist/server/amalgative-server.spec`
 *
 * Uses pure-Node POSIX `ar` and gzipped USTAR `tar` writers (zero external dpkg-deb dependency).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, inflateRawSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function padOctal(num, width) {
  return Math.max(0, num).toString(8).padStart(width - 1, "0") + "\0";
}

function tarHeader(name, size, mode, typeflag = "0", mtime = 1766016000) {
  const hdr = Buffer.alloc(512, 0);
  let cleanName = name.replace(/\\/g, "/");
  let prefix = "";
  if (Buffer.byteLength(cleanName) > 100) {
    const idx = cleanName.lastIndexOf("/");
    prefix = cleanName.slice(0, idx);
    cleanName = cleanName.slice(idx + 1);
  }
  hdr.write(cleanName, 0, Math.min(100, Buffer.byteLength(cleanName)), "utf8");
  hdr.write(padOctal(mode, 8), 100, 8, "ascii");
  hdr.write(padOctal(0, 8), 108, 8, "ascii");
  hdr.write(padOctal(0, 8), 116, 8, "ascii");
  hdr.write(padOctal(size, 12), 124, 12, "ascii");
  hdr.write(padOctal(mtime, 12), 136, 12, "ascii");
  hdr.fill(0x20, 148, 156); // checksum placeholder
  hdr.write(typeflag, 156, 1, "ascii");
  hdr.write("ustar\0", 257, 6, "ascii");
  hdr.write("00", 263, 2, "ascii");
  hdr.write("root", 265, 4, "ascii");
  hdr.write("root", 297, 4, "ascii");
  if (prefix) hdr.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix)), "utf8");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return hdr;
}

export function buildTarGz(entries) {
  const chunks = [];
  for (const e of entries) {
    if (e.type === "dir") {
      chunks.push(tarHeader(e.name.endsWith("/") ? e.name : `${e.name}/`, 0, e.mode ?? 0o755, "5"));
      continue;
    }
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
    chunks.push(tarHeader(e.name, data.byteLength, e.mode ?? 0o644, "0"));
    chunks.push(data);
    const pad = (512 - (data.byteLength % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 6 });
}

export function buildArArchive(members) {
  const parts = [Buffer.from("!<arch>\n", "ascii")];
  for (const m of members) {
    const data = Buffer.isBuffer(m.data) ? m.data : Buffer.from(m.data);
    const hdr = Buffer.alloc(60, 0x20);
    hdr.write(m.name.slice(0, 16), 0, Math.min(16, m.name.length), "ascii");
    hdr.write("1766016000", 16, 10, "ascii");
    hdr.write("0", 28, 1, "ascii");
    hdr.write("0", 34, 1, "ascii");
    hdr.write("100644", 40, 6, "ascii");
    hdr.write(String(data.byteLength), 48, Math.min(10, String(data.byteLength).length), "ascii");
    hdr.write("`\n", 58, 2, "ascii");
    parts.push(hdr, data);
    if (data.byteLength % 2 === 1) parts.push(Buffer.from("\n", "ascii"));
  }
  return Buffer.concat(parts);
}

function readAllZipEntries(zipPath) {
  const z = readFileSync(zipPath);
  let eocd = z.length - 22;
  while (eocd >= 0 && z.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error(`${zipPath}: not a valid zip archive`);
  const count = z.readUInt16LE(eocd + 10);
  let p = z.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    const method = z.readUInt16LE(p + 10);
    const csize = z.readUInt32LE(p + 20);
    const nlen = z.readUInt16LE(p + 28);
    const xlen = z.readUInt16LE(p + 30);
    const clen = z.readUInt16LE(p + 32);
    const extAttr = z.readUInt32LE(p + 38);
    const lho = z.readUInt32LE(p + 42);
    const rawName = z.subarray(p + 46, p + 46 + nlen).toString("utf8");
    p += 46 + nlen + xlen + clen;
    const rel = rawName.split("/").slice(1).join("/");
    if (!rel) continue;
    const mode = (extAttr >>> 16) & 0o777;
    if (rel.endsWith("/")) {
      out.push({ name: rel, type: "dir", mode: mode || 0o755 });
      continue;
    }
    const start = lho + 30 + z.readUInt16LE(lho + 26) + z.readUInt16LE(lho + 28);
    const slice = z.subarray(start, start + csize);
    const data = method === 0 ? Buffer.from(slice) : inflateRawSync(slice);
    out.push({ name: rel, type: "file", mode: mode || 0o644, data });
  }
  return out;
}

const SYSTEMD_UNIT = `[Unit]
Description=Amalgative Server (Apache-2.0 collaboration server)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/amalgative-server
Environment=AMED_DATA_DIR=/var/lib/amalgative-server
Environment=AMED_ENV_FILE=/etc/amalgative-server/server.env
EnvironmentFile=-/etc/amalgative-server/server.env
ExecStart=/opt/amalgative-server/start.sh
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
`;

const BIN_WRAPPER = `#!/bin/sh
set -eu
DIR="/opt/amalgative-server"
export AMED_DATA_DIR="\${AMED_DATA_DIR:-/var/lib/amalgative-server}"
export AMED_ENV_FILE="\${AMED_ENV_FILE:-/etc/amalgative-server/server.env}"
CMD="\${1:-start}"
case "\$CMD" in
  doctor) shift; exec "\$DIR/doctor.sh" "\$@" ;;
  start) shift; exec "\$DIR/start.sh" "\$@" ;;
  *) exec "\$DIR/start.sh" "\$@" ;;
esac
`;

export function buildDebFromEntries({ version, arch, entries }) {
  const controlText = [
    "Package: amalgative-server",
    `Version: ${version}`,
    "Section: net",
    "Priority: optional",
    `Architecture: ${arch}`,
    "Maintainer: Amalgative <support@amalgative.com>",
    "Homepage: https://amalgative.com/software/server/",
    "Description: Apache-2.0 self-hosted collaboration server for Amalgative Redline, Draft, and Sequence",
    "",
  ].join("\n");

  const postinst = `#!/bin/sh
set -e
mkdir -p /var/lib/amalgative-server /etc/amalgative-server
if [ ! -f /etc/amalgative-server/server.env ] && [ -f /etc/amalgative-server/server.env.example ]; then
  cp /etc/amalgative-server/server.env.example /etc/amalgative-server/server.env
  chmod 600 /etc/amalgative-server/server.env
fi
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
exit 0
`;
  const prerm = `#!/bin/sh
set -e
if [ "$1" = "remove" ] && command -v systemctl >/dev/null 2>&1; then
  systemctl stop amalgative-server.service >/dev/null 2>&1 || true
fi
exit 0
`;

  const controlTarGz = buildTarGz([
    { name: "./", type: "dir", mode: 0o755 },
    { name: "./control", type: "file", mode: 0o644, data: controlText },
    { name: "./postinst", type: "file", mode: 0o755, data: postinst },
    { name: "./prerm", type: "file", mode: 0o755, data: prerm },
  ]);

  const dataEntries = [
    { name: "./", type: "dir", mode: 0o755 },
    { name: "./opt/", type: "dir", mode: 0o755 },
    { name: "./opt/amalgative-server/", type: "dir", mode: 0o755 },
    { name: "./usr/", type: "dir", mode: 0o755 },
    { name: "./usr/bin/", type: "dir", mode: 0o755 },
    { name: "./usr/bin/amalgative-server", type: "file", mode: 0o755, data: BIN_WRAPPER },
    { name: "./lib/", type: "dir", mode: 0o755 },
    { name: "./lib/systemd/", type: "dir", mode: 0o755 },
    { name: "./lib/systemd/system/", type: "dir", mode: 0o755 },
    { name: "./lib/systemd/system/amalgative-server.service", type: "file", mode: 0o644, data: SYSTEMD_UNIT },
    { name: "./etc/", type: "dir", mode: 0o755 },
    { name: "./etc/amalgative-server/", type: "dir", mode: 0o755 },
    { name: "./var/", type: "dir", mode: 0o755 },
    { name: "./var/lib/", type: "dir", mode: 0o755 },
    { name: "./var/lib/amalgative-server/", type: "dir", mode: 0o755 },
  ];

  for (const e of entries) {
    if (e.type === "dir") {
      dataEntries.push({ name: `./opt/amalgative-server/${e.name}`, type: "dir", mode: e.mode });
    } else {
      dataEntries.push({ name: `./opt/amalgative-server/${e.name}`, type: "file", mode: e.mode, data: e.data });
      if (e.name === "server.env.example") {
        dataEntries.push({ name: "./etc/amalgative-server/server.env.example", type: "file", mode: 0o644, data: e.data });
      }
    }
  }

  const dataTarGz = buildTarGz(dataEntries);
  return buildArArchive([
    { name: "debian-binary", data: "2.0\n" },
    { name: "control.tar.gz", data: controlTarGz },
    { name: "data.tar.gz", data: dataTarGz },
  ]);
}

export function renderRpmSpec(version) {
  return [
    "Name:           amalgative-server",
    `Version:        ${version}`,
    "Release:        1%{?dist}",
    "Summary:        Apache-2.0 self-hosted collaboration server for Amalgative Redline, Draft, and Sequence",
    "License:        Apache-2.0",
    "URL:            https://amalgative.com/software/server/",
    `Source0:        amalgative-server-${version}-linux-x64.zip`,
    "%global debug_package %{nil}",
    "%global __os_install_post %{nil}",
    "",
    "%description",
    "Single-node self-hosted collaboration server backing Amalgative Redline, Draft, and Sequence.",
    "",
    "%prep",
    `unzip -q -o %{SOURCE0} -d %{_builddir}`,
    "",
    "%install",
    "rm -rf %{buildroot}",
    "mkdir -p %{buildroot}/opt/amalgative-server %{buildroot}/usr/bin %{buildroot}/lib/systemd/system %{buildroot}/etc/amalgative-server %{buildroot}/var/lib/amalgative-server",
    `cp -a %{_builddir}/amalgative-server-${version}-linux-x64/* %{buildroot}/opt/amalgative-server/`,
    "cp %{buildroot}/opt/amalgative-server/server.env.example %{buildroot}/etc/amalgative-server/server.env.example",
    "cat > %{buildroot}/usr/bin/amalgative-server <<'EOF'",
    BIN_WRAPPER.trimEnd(),
    "EOF",
    "chmod 755 %{buildroot}/usr/bin/amalgative-server",
    "cat > %{buildroot}/lib/systemd/system/amalgative-server.service <<'EOF'",
    SYSTEMD_UNIT.trimEnd(),
    "EOF",
    "",
    "%files",
    "/opt/amalgative-server",
    "/usr/bin/amalgative-server",
    "/lib/systemd/system/amalgative-server.service",
    "/etc/amalgative-server/server.env.example",
    "%dir /var/lib/amalgative-server",
    "",
    "%changelog",
    `* Fri Dec 18 2026 Amalgative <support@amalgative.com> - ${version}-1`,
    `- Automated release build for Amalgative Server ${version}`,
    "",
  ].join("\n");
}

function main() {
  const distDir = process.argv[2] || join(ROOT, "dist/server");
  const version = JSON.parse(readFileSync(join(ROOT, "apps/self-hosted/package.json"), "utf8")).version;
  mkdirSync(distDir, { recursive: true });

  const targets = [
    ["linux-x64", "amd64"],
    ["linux-arm64", "arm64"],
  ];
  let built = 0;
  for (const [zipTarget, debArch] of targets) {
    const zipPath = join(distDir, `amalgative-server-${version}-${zipTarget}.zip`);
    if (!existsSync(zipPath)) continue;
    const entries = readAllZipEntries(zipPath);
    const debBuf = buildDebFromEntries({ version, arch: debArch, entries });
    const outPath = join(distDir, `amalgative-server_${version}_${debArch}.deb`);
    writeFileSync(outPath, debBuf);
    console.log(`package-linux: wrote ${outPath} (${debBuf.byteLength} bytes)`);
    built += 1;
  }

  const specPath = join(distDir, "amalgative-server.spec");
  writeFileSync(specPath, renderRpmSpec(version));
  console.log(`package-linux: wrote ${specPath} (${built} .deb package(s) built)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:fs")).realpathSync(process.argv[1])) {
  main();
}
