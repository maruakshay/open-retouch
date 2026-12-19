<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
    <img src="docs/assets/logo.svg" alt="openretouch" width="330" />
  </picture>
</p>

<h3 align="center">Edit photos by just asking.</h3>

<p align="center">
  Tell your AI agent what you want in plain words. It edits the photo, checks its own work,<br />
  and gives you the finished files. Your originals are never touched.
</p>

<p align="center">
  <a href="docs/index.html"><b>Live demo</b></a> ·
  <a href="#what-you-can-make">Examples</a> ·
  <a href="#how-to-use-it">How to use it</a>
</p>

<p align="center">
  <img src="docs/assets/showcase/brochure-spreads.webp" alt="An 8-page studio brochure made with openretouch" width="900" />
</p>

---

## What is it?

openretouch is a free, open-source photo editor that your AI agent (Claude Code, Codex and others)
drives for you. You don't move sliders. You say things like:

> _"Make this a warm summer look and export it for Instagram."_
>
> _"Make a thank-you poster for the festival with the line-up for both days."_
>
> _"Turn these photos into an 8-page brochure as a PDF."_

The agent writes down every change in a small recipe file, renders the result, looks at it, fixes
anything that's off, and saves your files: JPG, PNG, WebP, AVIF, TIFF or a layered PSD.

## What you can make

### Photo edits

One street in Porto, two requests: _"a cinematic, warm summer look"_ and _"the same photo at night"_.

| Original                                                          | Warm summer                                                       | Night                                                            |
| ----------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------- |
| <img src="docs/assets/photos/porto-summer/00.webp" width="260" /> | <img src="docs/assets/photos/porto-summer/11.webp" width="260" /> | <img src="docs/assets/photos/porto-night/12.webp" width="260" /> |

Open the [live demo](docs/index.html) to watch these edits build up one step at a time.

### Print-ready PDF brochure

An 8-page A4 studio profile for Ashwastika Design Studio. Each page has its own layers (paper,
photos, type, lines), so changing one page re-renders only that page.

<p>
  <img src="docs/assets/showcase/brochure-p01.webp" width="200" alt="Brochure page 1" />
  <img src="docs/assets/showcase/brochure-p02.webp" width="200" alt="Brochure page 2" />
  <img src="docs/assets/showcase/brochure-p04.webp" width="200" alt="Brochure page 4" />
  <img src="docs/assets/showcase/brochure-p08.webp" width="200" alt="Brochure page 8" />
</p>

📄 **[Download the PDF](docs/assets/showcase/ashwastika-studio-profile.pdf)** (1.5 MB, web
quality)

### Redesign: before and after

Ashwastika Design Studio's hiring poster, rebuilt on the studio's own brand with a single request.
Same size, clearer details, and a big "Apply on WhatsApp" button.

| Before                                                                                         | After                                                                                           |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| <img src="docs/assets/showcase/hiring-before.webp" width="400" alt="Original hiring poster" /> | <img src="docs/assets/showcase/hiring-after.webp" width="400" alt="Redesigned hiring poster" /> |

### Posters and ads

| Rolling Loud India 2026 (fan-made poster)                                                                   | Eat Club Instagram ad                                                                                       |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| <img src="docs/assets/showcase/rolling-loud-india.webp" width="400" alt="Rolling Loud India 2026 poster" /> | <img src="docs/assets/showcase/eatclub-hungry-bombay.webp" width="400" alt="Eat Club Hungry, Bombay? ad" /> |
| Festival artwork, dates, venue and the line-up for both days.                                               | Food photo sharpened and graded, with headline, badge and button on top. 4:5 for the feed.                  |

_Brand names and logos belong to their owners and are shown only as examples of the work._

## How to use it

**1. Get the code** (you need [Node.js](https://nodejs.org) 22 or newer and [pnpm](https://pnpm.io))

```bash
git clone https://github.com/maruakshay/open-retouch
cd open-retouch
pnpm i
```

**2. Try an example** to check that it works

```bash
pnpm openretouch render examples/cinematic.json --proxy
```

**3. Add your photos** to the folder and open your AI agent there

```bash
claude
```

**4. Ask for what you want**

> _"Edit photo.jpg like a magazine portrait, soft warm skin, and export a 4:5 Instagram JPG."_

The agent does the rest. To change something, just ask again: _"a bit less warm"_ or _"make the sky
darker"_. Only that part is redone.

## Good to know

- **Your originals are safe.** openretouch never changes your files. It always writes new ones.
- **Every edit is saved as a recipe.** You can undo, tweak or reuse it later, or apply the same look
  to hundreds of photos.
- **It runs on your computer.** No uploads and no subscription.
- **It's free.** MIT license.

## More examples

The [`examples/`](examples/README.md) folder has ready-made edits you can render and change.

## Status

Editing, layers and exporting work today. Next up: letting the agent measure its own results (clipping,
colour, skin tones), smart AI masks, and object removal.

## For developers

The technical details live here:

- [Edit-file reference](docs/edit-file.md): every option in a recipe file
- [Design decisions](docs/decisions.md)
- [Contributing](CONTRIBUTING.md) and [agent conventions](AGENTS.md)

## License

MIT. Third-party parts are listed in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
