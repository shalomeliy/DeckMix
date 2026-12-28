---
name: verify
description: "Check a DeckMix change end to end by running it and trying to break it. Use before shipping any behavior change; not for docs-only changes."
---

# Verify

1. `npm run check` then `npm run build`.
2. Run the app (`deckmix-dev` in `.claude/launch.json`) and check the change there; read console errors.
3. Try to break it: empty folder, unsupported or corrupt file, very long names, same action twice, both decks playing, no MIDI controller, permission denied, 710 px viewport height.
4. Anything that needs real ears, real files or the DDJ-FLX4 is the owner's check: list it, do not claim it.

Report to the owner in Hebrew: what you ran, what it showed, and what was not checked. If something did not build or start, quote the error. Never weaken a check to make it pass. After a UI change, say how he can check it himself.

For a speed or size request, agree on a number first (for example "screen opens in under 500 ms"), measure before, change, measure again, and repeat until the number is met or you can say why it cannot be.
