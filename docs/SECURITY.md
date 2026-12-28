# Security

## Report a vulnerability

Please do not open a public issue. Use **Security > Report a vulnerability** in this repository. The report stays private until a fix is available.

Helpful details: version, browser, the steps, and a small sample file if one is needed. Remove confidential content from samples first.

## Supported versions

Only the latest release receives fixes.

## Areas that matter most

- Imported files: `.drawio`, SVG, PDF, PowerPoint, HTML and images come from outside and must never run code.
- The handover to draw.io: which window and origin receive the diagram, and the configured draw.io address.
- The content security policy in `serve.py` and in the templates under `deploy/`.

`serve.py` is meant for local use on your own computer. To host the app for others, use the templates in `deploy/`.
