# Security policy

SparkForge is maintained by Yusuf Didighar ([CloudAndDataUniverse](https://www.cloudanddatauniverse.com)) and the community.

## Supported versions

Security fixes go into the latest release. Please upgrade before reporting.

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private reporting instead:
**Security → Report a vulnerability** on this repository (or email **trainingatcdu@gmail.com**).
Include steps to reproduce and the affected version. We aim to acknowledge reports within 7 days.

## Security model

SparkForge is a **single-user, local** tool:

- The web server listens on `127.0.0.1` only and has **no authentication**. Anyone who can reach that address can run code
  as you, just like a local Jupyter server without a token. Do not expose the port to a network (port forwarding,
  `0.0.0.0`, tunnels, reverse proxies) unless you add your own authentication in front of it.
- Notebook cells, `%sh` and `%pip` run with your user's permissions by design.
- The AI assistant only talks to the model server URL you configure (default: local Ollama). If you point it at a remote
  service, your code and error messages are sent there.
- Delta Lake jars are downloaded from Maven Central over HTTPS and verified against their published SHA-1 checksums.
