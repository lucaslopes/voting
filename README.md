# Common Ground

An independent voting and participatory budgeting prototype. Try the browser edition at [Common Ground](https://lucaslopes.github.io/voting/). The GitHub Pages workflow publishes the built web app from this branch.

## Browser edition

In `web/`, use Node 24 and run `npm ci` followed by `npm run dev`. Practice ballots stay in your browser. Community ballots in this edition can be shared by exchanging files.

## SyftBox installation

Install [SyftBox](https://syftbox-documentation.openmined.org/get-started) and [uv](https://docs.astral.sh/uv/getting-started/installation/). Sign in and keep your SyftBox client running. Then run:

```sh
mkdir -p "$HOME/Code/common-ground-install"
git clone --branch gh-pages --single-branch https://github.com/lucaslopes/voting.git "$HOME/Code/common-ground-install/syftbox-voting"
syftbox app install "$HOME/Code/common-ground-install/syftbox-voting"
syftbox app list
```

Open the local URL assigned to the app. The default port is 8080. Keep the same app name and use the same SyftBox network on participating datasites. The browser edition includes more details under **How it works**.

The networked edition uses OpenMined’s SyftBox and FastSyftBox. The browser edition uses Paillier encryption for community ballots.
