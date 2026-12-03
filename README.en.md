# Common Ground

Rate proposals and plan participatory budgets with your community. Try the [website](https://lucaslopes.github.io/voting/), read the [full guide](https://lucaslopes.github.io/voting/#/how-it-works), or follow the steps below to install the SyftBox application. [Leia em português](README.md).

Common Ground is a prototype. Use it for community consultations with trusted people, read the privacy limits below, and do not assume a practice ballot has been sent over a network.

## Choose how to participate

| Path | What happens | How people collaborate |
| --- | --- | --- |
| Website practice | Rate a proposal or allocate a budget; the displayed outcome is simulated. | Practice stays in this browser. |
| Community votes on the website | Create or import a decision in **My votes**. | People exchange files manually; the web edition does not synchronize over SyftBox. |
| Installed SyftBox app | Each person runs a local app and uses an identity on the same SyftBox network. | Definitions, encrypted ballots and receipts synchronize according to network permissions and configuration. |
| Local app demo | Start the backend in demo mode to explore its interface. | Synthetic local data, not a connection to a real community. |

Installing the website as a browser app (PWA) provides the browser edition; it does not install or connect SyftBox. The website and local app use different interfaces and storage.

## Try the browser edition

Open [Common Ground](https://lucaslopes.github.io/voting/), choose an example and submit a rating or budget allocation. Its outcome is simulated. In **My votes**, you can also create a community vote: share its file, have participants import it, vote and return the file, then import the responses and close the vote to tally them.

Data belongs to the browser and website origin. Another browser, device, domain or port does not automatically share it. Export available backups before clearing browser data or changing devices. Organizer backups contain the decryption key: keep them safe and do not distribute them as ordinary voting files.

## Install the SyftBox app

This is the networked app, not the website demo. A *datasite* is the data space associated with a participant's identity; the SyftBox client synchronizes permitted files between datasites. Participants need compatible installations configured for the same network.

### 1. Prepare your tools

On macOS or Linux, install Git, [SyftBox](https://syftbox-documentation.openmined.org/get-started) and [uv](https://docs.astral.sh/uv/getting-started/installation/). The project launcher uses Python 3.12 to create its environment, which `uv` can prepare. Check the tools in a terminal:

```sh
git --version
uv --version
syftbox --help
syftbox app install --help
```

Configure and authenticate the client following the SyftBox guide. Keep it running during installation and synchronization; open a second terminal if necessary. Network availability, relay configuration and client versions affect communication. Commands and screens vary by version: consult your client's help.

### 2. Download and install

In another terminal, choose a location without an existing `syftbox-voting` folder and run:

```sh
mkdir -p "$HOME/Code/common-ground-install"
git clone https://github.com/lucaslopes/voting.git "$HOME/Code/common-ground-install/syftbox-voting"
syftbox app install "$HOME/Code/common-ground-install/syftbox-voting"
syftbox app list
```

The clone uses the default `main` branch. The folder is named `syftbox-voting`; the app uses that as its default namespace. Check that the client accepts the install and how it identifies the app. Installing from a local path depends on the client version; if unavailable, consult `syftbox app install --help` and that version's official documentation. Do not reinstall over existing data without a backup and checking how your client handles an existing installation.

The Python SyftBox CLI 0.2.11 accepted a local copy and listed it in an isolated synthetic configuration. It creates a link to that copy, so keep the folder in place. From the linked installation, `./run.sh` also started without `VOTING_DEMO` using a synthetic configuration, and `/health` returned success. The client and relay were inactive; these checks do not prove network authentication or synchronization, or compatibility with every client version.

### 3. Open and check

Open the local address assigned by the SyftBox client and check the identity shown on the page. The client assigns the port; `http://127.0.0.1:8080/` is the default only when `run.sh` runs directly without `SYFTBOX_ASSIGNED_PORT`. The local `/api/health` endpoint provides app status; keep its output on your device.

These steps describe the project's intended installation. Client, relay and voting-flow compatibility should be verified in each community's environment; opening a local page does not itself prove ballot delivery to other machines.

## Organize and vote using the networked app

1. **Organizer:** open your installation and create a rated decision or budget. The definition is made available for synchronization.
2. **Participant:** open your own installation on the same network, wait for the decision to appear, choose your response and submit it.
3. **Participant:** follow the status. **Queued** means delivery and confirmation are pending; **received** means the organizer acknowledged receipt; **counted** appears after tallying. If delivery fails, check the connection and follow the app's message.
4. **Organizer:** wait for expected receipts and ballots before closing. Closure is final and excludes later arrivals. The standard flow requires at least three valid ballots received by closure to publish a result; below that threshold the result is withheld.
5. Participants wait for the result to synchronize. A receipt does not itself mean a ballot was included in the final tally.

Multi-level budgeting and laboratory features are experimental. The presence of a screen or demonstration does not establish a complete production network flow.

## Privacy and backups

In the standard network app, the interface sends the selection to the local backend, which encrypts it before transport. Published definitions and outcomes are public to those with access; encrypted ballots and receipts use the configured synchronization mechanism. The network and operators may observe metadata. In the web edition, community ballots are encrypted in the browser and exchanged in files.

The organizer holds the private key and can decrypt individual ballots outside the normal flow. Encryption and a minimum ballot count do not guarantee anonymity or absolute secrecy, especially in small groups. Security also depends on devices, participants, permissions and the relay. Store organizer backups securely outside synchronized directories; losing the key can prevent tallying. Do not publish backups, credentials or logs containing private data.

## Troubleshooting

| Symptom | Check or action |
| --- | --- |
| `git`, `uv` or `syftbox` not found | Reopen the terminal after installation and run the version/help commands above. |
| App is missing | Check installation output, `syftbox app list`, the supplied path and your client version's documentation. |
| Local page does not open | Check that client and app are running; use the assigned port, not necessarily `8080`. |
| Decision or receipt is missing | Ensure everyone uses the same network, compatible app and running clients; allow time to synchronize. Queued is not confirmed delivery. |
| A closed vote has no result | Check that three valid ballots arrived before closure; below the threshold the result is withheld. |
| Website data is missing | Check browser, device and address. Local data does not automatically move; restore an appropriate backup if available. |

## Development and layout

```text
voting/main
├── web/ ── GitHub Actions build ──> GitHub Pages ──> browser
└── app.py + voting/ + assets/ + run.sh ──> local SyftBox app
```

`web/` contains the Vue app, tests and browser storage. `app.py` exposes the local service; `voting/` contains rules and persistence; `assets/` is the interface served by the local app; `run.sh` prepares the Python environment and starts the service. GitHub Pages hosts only the static `web/dist` build, not the backend.

To develop the web edition, use Node.js 24 and, from the clone root:

```sh
cd web
npm ci
npm run dev
```

Open the address printed by Vite. To validate and build the static site:

```sh
npm test
npm run build
npm run preview
```

Preview serves the build; it does not start SyftBox. `.github/workflows/pages.yml` tests, builds and publishes the web edition on pushes to `main` or manual runs.

To explore the backend without a configured client, from the clone root:

```sh
VOTING_DEMO=1 ./run.sh
```

Open `http://127.0.0.1:8080/` if no other port was configured. Stop it with `Ctrl+C`. In a clean copy, this command bootstrapped with `uv` 0.8.11 and Python 3.12.11, and `/health` returned success. Demo mode uses synthetic local data and does not establish network participation. With a configured client, direct execution using `./run.sh` uses the available SyftBox configuration. If set, `VOTING_PYTHON` must be an absolute executable interpreter with dependencies installed; `VOTING_PRIVATE_DIR` selects a private folder outside synchronized datasites.

Before contributing or asking an agent to work, run `git status -sb`, check the branch and preserve existing changes. Do not assume files from another checkout or tests absent from this tree belong to the published version. Validate the delivered snapshot and clearly report what was and was not tested.

## References

- [SyftBox getting started](https://syftbox-documentation.openmined.org/get-started) and [datasite structure](https://syftbox-documentation.openmined.org/reference/datasite-structure)
- [Install uv](https://docs.astral.sh/uv/getting-started/installation/)
- [FastSyftBox](https://github.com/OpenMined/fastsyftbox)
- [GPL-3.0 license](LICENSE)
