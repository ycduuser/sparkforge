# Contributing to SparkForge

SparkForge is an initiative by **[CloudAndDataUniverse](https://www.cloudanddatauniverse.com)**, created and maintained by **Yusuf Didighar** and built in the open for the community.

Thanks for helping! Bug reports, docs fixes, tests, new features and UI polish are all welcome.

## Ways to contribute

- **Report a bug:** open an issue with the *Bug report* form. Include your OS, Python and Java versions and the
  relevant part of `logs/kernel.log`.
- **Suggest a feature:** open an issue with the *Feature request* form, or start a thread in Discussions.
- **Send a pull request:** for anything larger than a small fix, open an issue first so we can agree on the approach.

## Development setup

Requirements: Python 3.11–3.14, JDK 17 or 21, Node.js (only for `node --check` on the JavaScript).

```bash
git clone https://github.com/ycduuser/sparkforge.git
cd sparkforge
python -m venv .venv
# Windows: .venv\Scripts\activate      Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
python app.py            # http://127.0.0.1:5000
```

There is no front-end build: edit files in `static/` and refresh the browser. Read
[docs/architecture.md](docs/architecture.md) for how the server, kernel and UI fit together.

## Checks (run before you push)

```bash
ruff check .                 # lint
ruff format .                # format (CI runs ruff format --check)
for f in static/*.js; do node --check "$f"; done
pytest -m "not integration"  # fast unit tests, no Spark needed
pytest -m integration        # starts a real local Spark (about a minute, needs Java)
```

CI runs all of these on Linux and Windows for every pull request. The Windows job matters: please don't merge changes
to file handling, paths or the launcher without it passing.

If you change `lib/winfs-src/`, rebuild the jar with `python scripts/build_winfs.py` and commit both.

## Coding guidelines

- Python: formatted with Ruff (line length 120). Keep `app.py` and `kernel.py` free of heavy new dependencies:
  SparkForge must install with `pip install -r requirements.txt` on a plain Windows laptop.
- JavaScript: plain ES2020, no framework, no bundler. Vendor third-party code in `static/vendor/` with its license and
  list it in `THIRD-PARTY-NOTICES.md`.
- UI: use the CSS variables in `notebook.css` so both themes keep working; check Forge Dark and Forge Light.
- User-facing text: plain, specific and short. Error messages should say what to do next.
- Add or update tests for behaviour changes, and docs for user-visible changes.

## Commits and pull requests

- Use clear commit messages in the imperative mood ("Add a branch filter to the Git view").
- Keep pull requests focused; fill in the template, including how you tested.
- Update `CHANGELOG.md` under **Unreleased**.
- Add yourself to [CONTRIBUTORS.md](CONTRIBUTORS.md) in your first pull request.

## Releases (maintainers)

1. Move the **Unreleased** entries in `CHANGELOG.md` under a new version heading, and bump `VERSION`,
   `VERSION = …` in `app.py` and `version` in `pyproject.toml`.
2. Commit, then tag and push: `git tag v1.0.0 && git push origin v1.0.0`.
3. The *Release* workflow builds the download ZIP and publishes a GitHub Release with the changelog notes.

By contributing you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
