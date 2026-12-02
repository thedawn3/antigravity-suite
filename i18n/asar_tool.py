#!/usr/bin/env python3
"""
asar_tool.py - Pure Python Electron .asar archive unpacker, packer, and editor.
Zero external dependencies. Compatible with macOS, Linux, and Windows.
"""

import os
import sys
import json
import struct
import hashlib
import argparse

BLOCK_SIZE = 4 * 1024 * 1024  # 4 MB for Electron integrity blocks

def compute_integrity(data: bytes) -> dict:
    blocks = []
    if len(data) == 0:
        blocks.append(hashlib.sha256(b'').hexdigest())
    else:
        for i in range(0, len(data), BLOCK_SIZE):
            chunk = data[i:i + BLOCK_SIZE]
            blocks.append(hashlib.sha256(chunk).hexdigest())
    return {
        "algorithm": "SHA256",
        "hash": hashlib.sha256(data).hexdigest(),
        "blockSize": BLOCK_SIZE,
        "blocks": blocks
    }

def read_header(asar_path: str):
    with open(asar_path, "rb") as f:
        u1, header_size = struct.unpack("<II", f.read(8))
        u2, json_len = struct.unpack("<II", f.read(8))
        json_bytes = f.read(json_len)
        header = json.loads(json_bytes.decode("utf-8"))
        base_offset = 8 + header_size
    return header, base_offset, header_size

def read_archive_into_memory(asar_path: str):
    header, base_offset, header_size = read_header(asar_path)
    file_map = {}
    with open(asar_path, "rb") as f:
        def traverse(curr, prefix=""):
            for name, node in curr.get("files", {}).items():
                p = f"{prefix}/{name}" if prefix else name
                if "files" in node:
                    traverse(node, p)
                elif "offset" in node:
                    offset = int(node["offset"])
                    size = int(node["size"])
                    f.seek(base_offset + offset)
                    file_map[p] = f.read(size)
        traverse(header)
    return header, file_map

def write_archive_from_memory(output_asar_path: str, header: dict, file_map: dict) -> str:
    # Flatten and update offsets
    offset = 0
    payload_parts = []

    def update_tree(curr, prefix=""):
        nonlocal offset
        for name, node in curr.get("files", {}).items():
            p = f"{prefix}/{name}" if prefix else name
            if "files" in node:
                update_tree(node, p)
            elif "offset" in node:
                content = file_map.get(p, b"")
                node["size"] = len(content)
                node["offset"] = str(offset)
                node["integrity"] = compute_integrity(content)
                payload_parts.append(content)
                offset += len(content)

    update_tree(header)

    json_str = json.dumps(header, separators=(",", ":"), ensure_ascii=False)
    json_bytes = json_str.encode("utf-8")
    header_sha256 = hashlib.sha256(json_bytes).hexdigest()

    total_header_pickle = 4 + 4 + len(json_bytes)
    header_size = (total_header_pickle + 3) & ~3
    padding = header_size - total_header_pickle
    header_obj_size = header_size - 4

    header_bin = struct.pack("<IIII", 4, header_size, header_obj_size, len(json_bytes)) + json_bytes + (b"\x00" * padding)

    # Write atomically via temp file
    temp_path = output_asar_path + ".tmp"
    with open(temp_path, "wb") as f:
        f.write(header_bin)
        for part in payload_parts:
            f.write(part)
    os.replace(temp_path, output_asar_path)
    return header_sha256

def unpack_asar(asar_path: str, dest_dir: str):
    os.makedirs(dest_dir, exist_ok=True)
    header, file_map = read_archive_into_memory(asar_path)

    for rel_path, data in file_map.items():
        full_path = os.path.join(dest_dir, rel_path)
        os.makedirs(os.path.dirname(full_path), exist_ok=True)
        with open(full_path, "wb") as f:
            f.write(data)

    # Save meta for unpacked files and executable flags
    meta_path = os.path.join(dest_dir, ".asar_header.json")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(header, f, indent=2, ensure_ascii=False)

    print(f"Extracted {len(file_map)} files to {dest_dir}")
    print(f"Archive metadata written to {meta_path}")

def pack_asar(src_dir: str, output_asar_path: str):
    meta_path = os.path.join(src_dir, ".asar_header.json")
    if os.path.exists(meta_path):
        with open(meta_path, "r", encoding="utf-8") as f:
            header = json.load(f)
    else:
        # Build fresh header from filesystem
        def build_tree(current_dir):
            tree = {"files": {}}
            for item in sorted(os.listdir(current_dir)):
                if item == ".asar_header.json" or item.startswith(".DS_Store"):
                    continue
                full_item = os.path.join(current_dir, item)
                if os.path.isdir(full_item):
                    tree["files"][item] = build_tree(full_item)
                else:
                    tree["files"][item] = {"size": os.path.getsize(full_item), "offset": "0"}
            return tree
        header = build_tree(src_dir)

    file_map = {}
    for root, dirs, files in os.walk(src_dir):
        for f in files:
            if f == ".asar_header.json" or f.startswith(".DS_Store"):
                continue
            full_path = os.path.join(root, f)
            rel_path = os.path.relpath(full_path, src_dir)
            with open(full_path, "rb") as fp:
                file_map[rel_path] = fp.read()

    write_archive_from_memory(output_asar_path, header, file_map)
    print(f"Packed {len(file_map)} files into {output_asar_path}")

def list_asar(asar_path: str):
    header, base_offset, header_size = read_header(asar_path)
    count = 0
    total_bytes = 0
    unpacked_count = 0

    print(f"{'SIZE':>10}  {'TYPE':<8}  {'PATH'}")
    print("-" * 60)

    def traverse(curr, prefix=""):
        nonlocal count, total_bytes, unpacked_count
        for name, node in sorted(curr.get("files", {}).items()):
            p = f"{prefix}/{name}" if prefix else name
            if "files" in node:
                traverse(node, p)
            else:
                count += 1
                sz = node.get("size", 0)
                total_bytes += sz
                if node.get("unpacked"):
                    unpacked_count += 1
                    t = "UNPACKED"
                else:
                    t = "FILE"
                print(f"{sz:>10}  {t:<8}  {p}")

    traverse(header)
    print("-" * 60)
    print(f"Total: {count} files ({total_bytes} bytes), {unpacked_count} unpacked, header size: {header_size} bytes")

def main():
    parser = argparse.ArgumentParser(description="Electron asar archive utility")
    subparsers = parser.add_subparsers(dest="cmd", required=True)

    unpack_parser = subparsers.add_parser("unpack", help="Unpack asar archive")
    unpack_parser.add_argument("asar", help="Path to input asar file")
    unpack_parser.add_argument("dir", help="Path to output directory")

    pack_parser = subparsers.add_parser("pack", help="Pack directory into asar archive")
    pack_parser.add_argument("dir", help="Path to source directory")
    pack_parser.add_argument("asar", help="Path to output asar file")

    list_parser = subparsers.add_parser("list", help="List files in asar archive")
    list_parser.add_argument("asar", help="Path to asar file")

    args = parser.parse_args()

    if args.cmd == "unpack":
        unpack_asar(args.asar, args.dir)
    elif args.cmd == "pack":
        pack_asar(args.dir, args.asar)
    elif args.cmd == "list":
        list_asar(args.asar)

if __name__ == "__main__":
    main()
