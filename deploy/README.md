# Hosting Dromedraft

Dromedraft is a static website. Any web server with HTTPS can deliver it, there is no database and no program on the server. HTTPS is required, because browsers allow screen capture only in a secure context (`localhost` counts as one).

The templates share two building blocks:

- **The files.** `scripts/package-runtime.sh` copies only what the browser needs. Tests, tools and build scripts stay out.
- **The security policy.** `scripts/render-policy.py` calculates the Content-Security-Policy from the delivered pages and fills it into a template. It contains hashes of the inline scripts, so render it again for every version and never edit it by hand.

| Path | Purpose |
|---|---|
| `apache/htaccess.template` | Web hosting with Apache. `build_web.py` fills it in, see below |
| `nginx/dromedraft.conf`, `nginx/snippets/` | Server block with TLS, shared with the container |
| `docker/` | Image based on nginx-unprivileged, runs without root and with a read-only file system |
| `iis/web.config` | Template for IIS 10 |
| `azure/staticwebapp.config.json` | Template for Azure Static Web Apps |
| `scripts/check-headers.sh` | Checks a running installation with curl: headers, file types, files that must not be public |
| `scripts/csp-probe.mjs` | Opens a running installation in Chrome and reports violations of the policy |

Run all commands in the root folder of the repository or of the unpacked server package.

## Web hosting and GitHub Pages

```sh
python3 tools/build_web.py --url https://www.example.org/dromedraft/ \
  --imprint https://www.example.org/legal --privacy https://www.example.org/privacy
```

Upload the content of `dist-web/website`, including the hidden file `.htaccess`.

GitHub Pages needs no upload: `.github/workflows/pages.yml` tests and publishes every change on `main` as soon as *Settings > Pages > Source* is set to *GitHub Actions*. GitHub Pages does not allow custom headers. The policy is therefore part of the pages themselves, and the protection against being framed by other sites (`frame-ancestors`) is missing there.

## Docker

```sh
docker build -f deploy/docker/Dockerfile -t dromedraft:1.0.0 .
docker run -d --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8090:8080 dromedraft:1.0.0
```

Or with a configuration file, see `docker/dromedraft.config.json`:

```sh
cd deploy/docker && docker compose up -d --build
```

The container speaks HTTP on port 8080. Put a reverse proxy with TLS in front of it.

## nginx

```sh
deploy/scripts/package-runtime.sh . build/runtime
sudo install -d /etc/nginx/snippets/dromedraft /srv/www/dromedraft/releases
sudo cp -R build/runtime /srv/www/dromedraft/releases/1.0.0
sudo ln -sfn /srv/www/dromedraft/releases/1.0.0 /srv/www/dromedraft/current
sudo cp deploy/nginx/snippets/{site,headers,nonruntime}.conf /etc/nginx/snippets/dromedraft/
sudo python3 deploy/scripts/render-policy.py \
  --template deploy/nginx/snippets/policy.conf.template \
  --out /etc/nginx/snippets/dromedraft/policy.conf
sudo cp deploy/nginx/dromedraft.conf /etc/nginx/conf.d/   # set host name and certificate
sudo nginx -t && sudo systemctl reload nginx
```

To go back to an earlier version, point `current` to its folder and render `policy.conf` from that version.

## IIS

```sh
deploy/scripts/package-runtime.sh . build/runtime
python3 deploy/scripts/render-policy.py --template deploy/iis/web.config --out build/runtime/web.config
```

Copy `build/runtime` to the folder of the site. The comment in `web.config` lists what has to be set on the server itself.

## Azure Static Web Apps

```sh
deploy/scripts/package-runtime.sh . build/runtime
python3 deploy/scripts/render-policy.py \
  --template deploy/azure/staticwebapp.config.json --out build/runtime/staticwebapp.config.json
```

Deploy the folder `build/runtime`.

## Configuration

The optional file `dromedraft.config.json` lies next to `index.html`:

| Field | Effect |
|---|---|
| `drawioUrl` | Address that *Open in draw.io* uses. Without it `https://app.diagrams.net`, with `false` the button disappears |
| `imprintUrl`, `privacyUrl` | Links to your legal notice and privacy policy |

Dromedraft neither contains nor embeds draw.io, it opens it in a new tab. This needs the header `Cross-Origin-Opener-Policy: same-origin-allow-popups`, which all templates set.

## Check the installation

```sh
deploy/scripts/check-headers.sh https://dromedraft.example.org
node deploy/scripts/csp-probe.mjs --base https://dromedraft.example.org --demo
```

Add `--no-hsts` if the server does not send `Strict-Transport-Security`, as in the Apache template.
