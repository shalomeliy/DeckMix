# Security: what matters here

No backend, so there is no account or tenant data to protect on a server.

1. Damage to the user's music files.
2. Malformed audio files or tags breaking the parser or the screen.
3. Data leaving the machine: today one request, a song name to Apple's iTunes search, on click only.
4. A bad dependency or vendored code.

Adding any server endpoint changes this list: see the access-control rule in `../CLAUDE.md`.
