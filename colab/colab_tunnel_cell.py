"""
Copy-paste this snippet into a cell in your existing Google Colab notebook
(after Ollama is running and your model is pulled).

In Colab, run these shell commands first in the same cell:
    !curl -fsSL -o /tmp/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
    !chmod +x /tmp/cloudflared
"""

import re
import subprocess
import time

tunnel = subprocess.Popen(
    [
        "/tmp/cloudflared",
        "tunnel",
        "--url",
        "http://127.0.0.1:11434",
        "--http-host-header=localhost:11434",
    ],
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
    text=True,
)

public_url = None
for _ in range(90):
    line = tunnel.stdout.readline()
    if not line:
        time.sleep(0.25)
        continue
    match = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", line)
    if match:
        public_url = match.group(0)
        break

print("Paste this URL into FROM -> Settings:")
print(public_url or "Tunnel did not print a URL yet — wait a moment or re-run.")
