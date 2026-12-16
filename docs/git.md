# Git: version control for your notebooks

SparkForge has Git built in, so you can practise the workflow data teams use every day: **pull, branch, commit, push,
pull request, merge**. It works with **GitHub**, **Azure DevOps (Azure Repos)**, any HTTPS Git server, or an offline
**practice remote** that needs no account at all.

![Changes view](images/git-changes.png)

## Contents

- [What you need](#what-you-need)
- [Where things live](#where-things-live)
- [Set up your identity and accounts](#set-up-your-identity-and-accounts)
- [Exercise 1: your first commit (offline)](#exercise-1-your-first-commit-offline)
- [Exercise 2: get a teammate's change](#exercise-2-get-a-teammates-change)
- [Exercise 3: resolve a merge conflict](#exercise-3-resolve-a-merge-conflict)
- [Exercise 4: feature branches and merging](#exercise-4-feature-branches-and-merging)
- [Exercise 5: GitHub and pull requests](#exercise-5-github-and-pull-requests)
- [Exercise 6: Azure DevOps](#exercise-6-azure-devops)
- [Notebook formats and outputs](#notebook-formats-and-outputs)
- [Reference: every button](#reference-every-button)
- [Troubleshooting](#troubleshooting)
- [Security](#security)

## What you need

- **Git** installed: <https://git-scm.com/downloads>. On Windows, the installer's default options are fine. Restart
  SparkForge afterwards; the start-up check reports the Git version it found.
- For GitHub or Azure DevOps: an account and a **personal access token** (steps below). The practice remote needs nothing.

## Where things live

| What | Where |
|---|---|
| Your repos (clones and new ones) | `repos/<name>/` next to SparkForge. Each one is a normal Git repo you can also open in VS Code or a terminal |
| Practice remotes | `repos/.remotes/<name>.git`: bare repos acting as "the server" |
| Removed repos and deleted files | `repos/.trash/`: nothing is deleted for good from the UI |
| Notebook outputs inside repos | `<repo>/.sparkforge/`: never committed (listed in `.git/info/exclude`) |
| Tokens | `~/.sparkforge/git_accounts.json` in your user profile, **never** in a project or repo (see [Security](#security)) |

The **Workspace** panel lists repos under **Repos**. Expand one to see its files: notebooks open in tabs (with a ⎇ icon),
other text files (README, `.py` modules, `.sql`, YAML) open in a simple editor. Colours show Git status:
**M** modified, **A** new, **D** deleted, **!** conflict.

The **Git** button in the left rail (or the ⎇ pill next to a repo notebook's title) opens the **Git view** with three
tabs: **Changes**, **History** and **Branches**.

## Set up your identity and accounts

Open **Workspace → Repos → ⚙** (Git accounts).

1. **Your identity.** Enter your name and email and press **Save identity**. Git stamps them on every commit. Use the
   email of your GitHub / Azure DevOps account so commits link to your profile.
2. **GitHub** (optional). Press **Create a token ↗**. On GitHub, create a *fine-grained* token:
   - Repository access: *All repositories* (or only the ones you want to use).
   - Permissions: **Contents: Read and write**. Add **Administration: Read and write** only if you want to create
     repositories from SparkForge.
   - A classic token with the `repo` scope also works.

   Paste it and press **Connect GitHub**. SparkForge checks it and shows *connected as &lt;your login&gt;*.
3. **Azure DevOps** (optional). Enter your organization (the `myorg` in `dev.azure.com/myorg`) and press
   **Create a token ↗**. Give the token **Code: Read & write** (add **Code: Manage** to create repos from SparkForge) and
   **Project and Team: Read**. Paste it and press **Connect Azure DevOps**.

## Exercise 1: your first commit (offline)

1. In the Git view press **Practice offline** (or **Repos → ＋ New** and choose **Practice remote**).
   Name it `spark-practice` and press **Create repository**. You get a README, a `.gitignore` and
   `notebooks/analysis.ipynb`, already committed and pushed to the practice remote.
2. Open `notebooks/analysis.ipynb` from the repo tree and change a cell, e.g. add
   `print("hello, version control")`. The notebook autosaves; the file turns orange (**M**).
3. Click the **⎇ spark-practice main** pill next to the notebook title. The **Changes** tab shows the notebook
   **cell by cell**: green lines were added, red lines removed.
4. Type a commit message that says *what* and *why*, e.g. `Print a greeting`, and press **Commit & push**.
5. Open **History**: your commit is on top, with `main` and `origin/main` labels on it. They point at the same commit,
   which means the server has everything you have.

## Exercise 2: get a teammate's change

1. On the practice banner press **Teammate edits README**. SparkForge pushes a commit as "Teammate" to the practice remote.
2. The Git view now shows **The remote has 1 commit you don't have yet** and **↓ Pull 1**.
   (**Fetch** only *checks* for new commits; **Pull** downloads *and* merges them.)
3. Press **Pull**. Open `README.md`: the teammate's line is there. In **History**, the teammate's commit appears.

## Exercise 3: resolve a merge conflict

A conflict happens when you and someone else change **the same lines** and Git can't decide which to keep.

1. Press **Teammate edits a notebook**: the teammate changes the first code cell of `analysis.ipynb`.
2. *Without pulling*, edit the same first code cell yourself, and commit it (**Commit**, not push).
3. Press **Pull**. SparkForge shows **Merge in progress** and marks the notebook with **!**.

![Conflict](images/git-conflict.png)

4. Choose **Keep my version** or **Take their version**. For plain text files (README, `.py`, `.sql`) you can also open
   the file, keep the lines you want, delete the `<<<<<<<`, `=======` and `>>>>>>>` marker lines, save, and choose
   **mark it as resolved**.
5. Press **Commit & push** to finish the merge. In **History** you'll see a merge commit (blue dot) joining both lines of work.

Changed your mind halfway? **Abort merge** puts everything back to how it was before the pull.

> Notebooks are JSON, so editing conflict markers inside them by hand is error-prone. Pick a version, then re-apply any
> edits you still want from the other side, and commit again.

## Exercise 4: feature branches and merging

1. Open the **Branches** tab. Under **New branch** type `feature/weekly-report` and press **Create & switch**.
   The branch pill now says `feature/weekly-report`.
2. Make a change (e.g. add a section to `README.md`) and **Commit & push**. The branch now exists on the remote too.
3. Switch back: **Branches → main → Switch**. Your change isn't on `main`, so the README goes back to the old text.
4. Press **Merge into main** next to `feature/weekly-report`, then **Push**.
5. Delete the branch: **Delete**. Git only lets you delete branches whose work has been merged or pushed.

![Branches](images/git-branches.png)

## Exercise 5: GitHub and pull requests

1. Connect GitHub (see [accounts](#set-up-your-identity-and-accounts)).
2. **Repos → ＋ New**, choose **GitHub**, keep **Private repository** ticked, and create `spark-notebooks`.
   SparkForge creates the repository on GitHub and pushes the first commit. Or use **Repos → ⤓ Clone → GitHub** and
   pick one of your existing repositories.
3. Create a branch `feature/clean-data`, change a notebook, **Commit & push**.
4. Press **⇄ Create pull request**. GitHub opens with the pull request form already filled in
   (`feature/clean-data` → `main`). Write a description and create it.
5. Review the diff on GitHub (notebooks saved by SparkForge contain no outputs, so the diff is just your code), then
   **Merge pull request**.
6. Back in SparkForge: switch to `main` and **Pull**. Delete your local feature branch.

Repos made elsewhere work too: anything you can clone over HTTPS can be cloned with **Clone → URL**.

## Exercise 6: Azure DevOps

The same flow, with Azure Repos:

1. Connect Azure DevOps (organization + token).
2. **Repos → ＋ New → Azure DevOps**, choose the **project**, and create the repo. Or **Clone → Azure DevOps** to
   browse the repositories in your organization.
3. Branch, commit and push as before. **⇄ Create pull request** opens Azure DevOps' *New pull request* page for your
   branch. Reviewers, work items and build validation all work as in any Azure DevOps project.

## Notebook formats and outputs

Inside repos, SparkForge saves notebooks **without outputs**, so commits contain only code and diffs stay readable. Your
outputs are not lost: they are cached in `<repo>/.sparkforge/` and shown again when you reopen the notebook, as long as
the cell's code hasn't changed.

Notebooks in repos are Jupyter `.ipynb` files, so they also open in Jupyter, VS Code and GitHub's notebook viewer.
SparkForge keeps cell ids stable, so diffs stay small. Other files in a repo (`.py` modules, `.sql`, README, YAML) open
in the text editor.

## Reference: every button

| Where | Button | What it does (Git command) |
|---|---|---|
| Git view | **⟳ Fetch** | Asks the remote what's new, without changing your files (`git fetch`) |
| Git view | **↓ Pull** | Downloads the remote's commits and merges them into your branch (`git pull --no-rebase`) |
| Git view | **↑ Push** | Uploads your commits; the first push of a branch also sets its upstream (`git push -u origin HEAD`) |
| Git view | **⇪ Publish repo** | Creates the remote (practice, GitHub, Azure DevOps or a URL) and pushes |
| Git view | **⇄ Create pull request** | Opens the provider's pull request page for the current branch |
| Changes | checkboxes + **Commit** | Commits only the ticked files (`git add` + `git commit`) |
| Changes | **↶** / **Discard…** | Throws away uncommitted changes in a file (`git restore`). Cannot be undone |
| Changes | **Keep my version / Take their version** | Resolves a conflict (`git checkout --ours/--theirs` + `git add`) |
| Banner | **Abort merge** | `git merge --abort` |
| Branches | **Create & switch** | `git switch -c <name>` |
| Branches | **Switch** / **Check out** | `git switch <name>` (remote branches get a local tracking branch) |
| Branches | **Merge into …** | `git merge <branch>` into the current branch |
| Branches | **Delete** | `git branch -d` (refuses if the work isn't merged anywhere) |
| History | a commit | Shows its message, author and the diff of every file |
| Practice banner | **Teammate edits …** | Pushes a commit as "Teammate" to the practice remote (never to GitHub or Azure DevOps) |

Everything is regular Git, so you can mix SparkForge with the command line, VS Code or GitHub Desktop on the same
`repos/<name>` folder.

![History](images/git-history.png)

## Troubleshooting

| Message | Fix |
|---|---|
| *Git is not installed* | Install Git from <https://git-scm.com/downloads> and restart SparkForge |
| *Git needs your name and email* | Git accounts (⚙) → Your identity |
| *Authentication failed* | The token is missing, expired or lacks permissions. Paste a new one in Git accounts. GitHub: Contents read/write. Azure DevOps: Code read & write |
| *Repository not found* | Check the URL, and that the token can see the repository (fine-grained GitHub tokens only see the repos you selected) |
| *The remote has commits you don't have yet. Pull first* | Someone pushed before you. **Pull**, resolve any conflicts, then **Push** |
| *You have uncommitted changes that this would overwrite* | Commit or discard your changes, then switch branch / pull again |
| *Cannot open this notebook: it has Git merge conflicts* | Resolve the file in the Git view's Changes tab; the tab reopens by itself |
| Behind a company proxy | Git uses your system's Git configuration (`git config --global http.proxy …`) |

## Security

- Tokens are stored in your **user profile** (`~/.sparkforge/git_accounts.json`), never in SparkForge's folder or in a
  repo, so they can't be committed by accident. On **Windows** they are encrypted with DPAPI, so only your Windows
  account can decrypt them. On Linux/macOS the file is readable only by your user.
- Tokens reach Git through environment variables for that one command. They never appear on a command line, in a
  repo's `.git/config`, or in remote URLs, and they are only sent to the host they belong to (github.com or
  dev.azure.com).
- The server listens on `127.0.0.1` only. **Disconnect** in Git accounts forgets a token; revoke it on GitHub /
  Azure DevOps too if you no longer need it.

---

<p align="center"><a href="https://www.cloudanddatauniverse.com"><img src="images/cdu-logo.png" width="28" alt="CloudAndDataUniverse logo" align="absmiddle"></a>&nbsp;<sub>SparkForge is an initiative by <a href="https://www.cloudanddatauniverse.com"><b>CloudAndDataUniverse</b></a> · <a href="../README.md">Back to README</a></sub></p>
