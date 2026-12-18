# Third-party notices

Crewbot is MIT-licensed (see `LICENSE`). It bundles or depends on the third-party work listed below. npm dependencies not listed here are covered by their own licenses, included in their packages.

## Playwright MCP

Each Bot computer installs [Playwright MCP](https://github.com/microsoft/playwright-mcp) (`@playwright/mcp`, pinned in `server/src/playwright.ts` and `docker/desktop/Dockerfile`) from npm, together with Node.js from nodejs.org. The tool names, descriptions and input schemas in `server/src/agent/playwright-tools.ts` are taken from it. Playwright MCP is Copyright (c) Microsoft Corporation and licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).

## Lucide icons

The web UI's icons come from [Lucide](https://lucide.dev), via the `lucide-react` package (pinned to 1.61.0 in `web/package.json`). They are rendered in `web/src/components/Icon.tsx`, `web/src/components/config/glyphs.tsx` and `web/src/components/VoiceCallBar.tsx`.

```
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

Some Lucide icons are derived from [Feather](https://feathericons.com). Those are under the MIT License:

```
Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## App logos

The Connect Apps screen and app cards show each app's logo by loading it at runtime from Composio's logo service (`https://logos.composio.dev/api/<toolkit>`). No logos are bundled in this repository. When a logo can't load, the UI shows a letter tile instead. Each logo is a trademark of its owner, and showing one implies no endorsement.

The "Sign in with Google" button shows Google's "G" mark, which is a trademark of Google LLC.

## Original artwork

The bot avatar characters (`web/src/avatar/`, except `halloweenCostumes.ts`; see below) were made for this project. They are drawn from basic geometry and covered by the project's MIT license.

The Crewbot logo (`assets/logo.jpg`, and the favicon and app icons made from it) is the project owner's official logo.


## OpenMausBot (Halloween theme)

The Halloween theme adapts work from OpenMausBot, https://github.com/milind-soni/OpenMausBot,
Copyright 2026 Milind Soni and OpenMausBot contributors, licensed under the Apache License,
Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0):

- `web/src/avatar/halloweenCostumes.ts`: the ten Halloween costume drawings (pumpkin, ghost,
  witch, bat, cat, skull, monster, mummy, vampire, spider), taken from
  `packages/phone-protocol/src/carved-bodies.ts`. The drawing data is unchanged; the file layout
  and the renderer (`web/src/avatar/CostumeAvatar.tsx`) were written for this project.
- `web/src/styles/tokens.css` (the `[data-skin='halloween']` block): colour values from the
  "halloween" skin in `src/styles.css`, mapped onto this app's colour tokens.
- `web/src/styles/chat.css` and `web/src/styles/config.css`: the cobweb and bat artwork and the
  bat animation from the same stylesheet.

Changes: colours were mapped onto this project's tokens, the decorations moved to this app's chat
pane, and costumes are drawn at rest with a light face on dark colours. OpenMausBot's mascot and
the OpenMausBot and MausBot names are trademarks of their owner and are not used here. Its NOTICE
file says, in part: "OpenMausBot / Copyright 2026 Milind Soni and OpenMausBot contributors".
