# Lampa Helper

A single Lampa plugin, [`helper.js`](helper.js) (version 1.9.0). It adds playback, viewing-history, region, age-confirmation, and Online Mod fixes.

## Install

1. Enable GitHub Pages in **Settings → Pages**. Select **Deploy from a branch**, then choose `main` and `/ (root)`.
2. In Lampa, open **Settings → Extensions → Add plugin** and enter the direct HTTPS URL to `helper.js`:

   ```text
   https://justbench.github.io/lampa/helper.js?v=8
   ```

3. Reload Lampa.

Add the plugin separately in each browser or Lampa device where you want to use it. To remove it, delete it from Extensions and reload Lampa.

## Features

### Playback and trailers

- The Play button opens the installed Online Mod directly when its source is available and visible. Otherwise, Lampa shows its regular source menu.
- Lampa's native Trailers button is moved next to Play, retaining its original handler.
- Online Mod is a separate plugin and must remain installed: <https://nb557.github.io/plugins/online_mod.js>.

### Viewing history

Selecting a movie or series card in Lampa's viewing history opens its full page directly instead of opening the per-day viewing-history panel. Version 1.8.2 installs the handler early and also covers cards already on screen. This behavior still needs live verification after the update.

### HDrezka through your own Cloudflare Worker

The HDrezka username and password are stored only as secrets of the Cloudflare Worker in [`proxy/`](proxy/). The Worker logs in once, keeps the session in Workers KV, and logs in again only when HDrezka drops the session. Session cookies never reach the devices.

Outside Android, the helper removes Online Mod's HDrezka username, password, cookie, login, and logout entries, wipes their stored values, and adds one field: **Access key** (`Ключ доступа`). Enter it once per device in **Settings → Online Mod → HDrezka**; the helper then reports whether the login works. The key is stored on the device only and must never be committed.

If HDrezka rejects the password, the Worker stops trying until the secret changes, and Online Mod shows `Обнови пароль в Cloudflare`.

On Android, Online Mod's native login behavior is preserved.

**Worker setup** (Cloudflare dashboard → `rezka-proxy` → Settings → Variables and secrets, type **Secret**):

| Name | Value |
| --- | --- |
| `REZKA_LOGIN` | HDrezka username or e-mail |
| `REZKA_PASSWORD` | HDrezka password |
| `ACCESS_KEY` | your own key, at least 10 Latin letters and digits |

The KV binding is `SESSION` (see `proxy/wrangler.toml`). Only `rezka.ag`, `hdrezka.ag`, `kvk.zone`, `filmix.gg`, and `filmixapp.cyou` can be proxied; `ALLOWED_HOSTS` adds more.

HDrezka answers film pages requested directly from Cloudflare with an empty 500, so the Worker fetches pages through the user's own Deno Deploy proxy (`PAGE_PROXY` in `proxy/worker.js`; nb557's `deno_worker.js` with a host allowlist). The password goes from the Worker straight to HDrezka and never passes through that proxy.

### Region handling

Lampa falls back to the Russian region when its geo lookup fails or returns an invalid value. The helper checks the same geo service over HTTPS, then HTTP, and adjusts Lampa's RU/BY region checks using the result. If the lookup fails, those checks return false and Lampa's user settings determine the behavior. Other region checks are left unchanged.

Outside RU/BY, the helper prevents Lampa's LGBT keyword and catalog-list checks from running unless **Block LGBT content** is enabled. It also restores that setting when Lampa hides it based on its region result.

### Adult-content confirmation

After **I am 18 or older** is confirmed (`adult_content_view = true`), the helper clears TMDB's `adult` flag when the full card starts. This removes the adult-content warning and poster badge that Lampa's keyword-only confirmation does not clear.

## Compatibility and verification

The code uses ES5 syntax for older TV browsers and retries installation while Lampa APIs and Online Mod settings become available. Changes to those APIs may require updates.

The Online Mod Play-menu and Trailers behavior was previously checked in a local web build. The viewing-history handling has not yet been verified after the 1.8.2 update. TV-device compatibility and actual video playback have not been verified.

The Worker was tested locally against a simulated HDrezka: login, search, repeated login after a lost session, and a wrong password.
