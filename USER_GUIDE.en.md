# OrgonLink — User Guide

OrgonLink is a non-custodial browser extension wallet for the **Orgon** blockchain. "Non-custodial" means your keys are stored only on your device, encrypted: nobody — including the developers — can access your funds. You are responsible for keeping your password and seed phrase safe.

🌐 **На русском:** [USER_GUIDE.md](USER_GUIDE.md)

Install the extension in one click from the [Chrome Web Store](https://chromewebstore.google.com/detail/orgonlink/ebibnbhbnlagkamdlpkbenbjfnbiffib). For install details see [INSTALL.md](INSTALL.md); how to use the wallet is below.

> The screenshots below show the interface in Russian; the extension also has English and other languages (switch the language under **Settings**).

## Contents

- [First run: create or import a wallet](#first-run-create-or-import-a-wallet)
- [Main screen: Assets](#main-screen-assets)
- [Receiving funds](#receiving-funds)
- [Sending ORGON and tokens](#sending-orgon-and-tokens)
- [Swapping tokens](#swapping-tokens)
- [oRC-20 tokens](#orc-20-tokens)
- [Accounts and multiple wallets](#accounts-and-multiple-wallets)
- [Transaction history](#transaction-history)
- [Resources: staking and delegation](#resources-staking-and-delegation)
- [Voting for validators](#voting-for-validators)
- [Multisig](#multisig)
- [Connecting to dApps and the DAPPS tab](#connecting-to-dapps-and-the-dapps-tab)
- [Networks and settings](#networks-and-settings)
- [Locking and security](#locking-and-security)
- [Troubleshooting](#troubleshooting)

---

## First run: create or import a wallet

When you first open the extension, choose one of:

1. **New wallet.** The extension generates a seed phrase (a mnemonic of several words).
   - **Write the phrase down and store it safely**, and never share it. It is the only way to restore your wallet.
   - Confirm you have saved it, then continue.
2. **Import wallet** — if you already have one:
   - by **seed phrase** (BIP39), or
   - by **private key**.

Then set an **encryption password**. It encrypts the wallet in this browser and is required to unlock it. It cannot be recovered — if you forget it, the wallet can only be restored from the seed phrase.

> **Important.** The seed phrase and private key grant full access to your funds. Never enter them on websites and never send them to anyone. OrgonLink never asks for your seed phrase after the wallet is created.

## Main screen: Assets

![Assets screen](docs/screenshots/assets.png)

At the bottom there are four tabs: **Assets**, **History**, **DAPPS**, **Settings**.

On the **Assets** tab:

- Top: the **current network** (Mainnet or Quasar) and a lock button.
- Your **address** (tap to copy).
- Three buttons: **Send**, **Receive**, **Swap**.
- The asset list: the native **ORGON** coin and any added oRC-20 tokens with balances.
- An **"+ Add token"** button at the bottom.

## Receiving funds

1. Tap **Receive**.
2. Your address and a **QR code** are shown.
3. Copy the address or let the sender scan the QR.

An Orgon address starts with a lowercase **o**. The same address can be reused.

## Sending ORGON and tokens

1. Tap **Send** (for a token, open the token and choose send).
2. Enter the **recipient address**. You can pick one from the **address book** (contacts).
3. Enter the **amount** ("Max" / "Whole balance" fills in the available balance).
4. If needed, check the **fee limit** — this is the maximum fee in ORGON, not the actual amount; the network only charges what is spent.
5. Tap **Confirm** and review the details.

You need a small amount of **ORGON** on your balance for the fee. Sending oRC-20 tokens costs more fee than native ORGON.

## Swapping tokens

The **Swap** button lets you exchange one token for another. Enter an amount — the wallet shows how much you will receive — and confirm. Available pairs depend on the network.

## oRC-20 tokens

To make a token appear in the list:

1. Tap **"+ Add token"**.
2. Paste the token's **contract address**.
3. The wallet pulls the name, symbol and decimals and shows the balance.

Amounts respect each token's decimals. Some tokens (for example oRC-200R securities) have **0 decimals** — their balances are whole numbers.

## Accounts and multiple wallets

The **Accounts** menu lets you:

- switch between accounts;
- add a **new account** within the current seed phrase (an HD account);
- create a **brand-new wallet** (a new seed phrase);
- import a wallet by seed phrase or private key.

Each account has its own name and address.

## Transaction history

The **History** tab shows your incoming and outgoing operations: amount, time, status and a link to the explorer. Data is fetched from a network node, so an internet connection is required.

## Resources: staking and delegation

![Staking and resources](docs/screenshots/staking.png)

On Orgon, operations consume resources: **bandwidth** and **energy** (for smart contracts). You obtain them by freezing ORGON.

- **Freeze (stake):** freeze ORGON to receive bandwidth or energy. Frozen funds are not spent but are temporarily locked.
- **Unfreeze:** starts an **unfreeze period**; after it, the funds can be withdrawn ("Ready to withdraw").
- **Delegation:** frozen resources can be **delegated** to another address. The "recipient can use the resource immediately" option transfers it at once.

## Voting for validators

![Voting for validators](docs/screenshots/voting.png)

By freezing ORGON you gain voting power and can vote for validators (witnesses), supporting the network and earning **voting rewards**.

1. Open **Voting** → the list of **validators**.
2. Distribute your votes across validators. The counter shows "**My votes N / 34**".
3. Confirm.

> On Orgon you can vote for at most **34 validators**. Rewards accrue separately and are claimed manually ("Voting rewards").

## Multisig

![Multisig](docs/screenshots/multisig.png)

OrgonLink supports **multisig** (several signers on one address):

- **Create multisig** — set the signers, their weights and the threshold.
- Sign transactions that require multiple signatures, with a defined **signing deadline**.

This is for advanced scenarios (treasury, joint control of funds).

## Connecting to dApps and the DAPPS tab

![dApp transaction confirmation](docs/screenshots/dapp.png)

Web apps (dApps) on Orgon can connect to the wallet.

1. On the site, click "Connect wallet" — an OrgonLink window opens.
2. Check the site's domain and click **Connect**. The site receives **only your address** and may request signatures — it has **no access to your keys** and cannot spend funds without your confirmation.
3. Each transaction and signature is requested separately; you approve or reject it in the wallet window.

The **DAPPS** tab shows the **connected sites** and the address they can see. The **"Revoke"** button removes a site's access — it will request connection again next time.

## Networks and settings

The **Settings** tab:

- **Network:** **Mainnet** (production) or **Quasar** (testnet). Make sure the right network is selected — addresses are the same, but funds on different networks are independent.
- **Theme** (light/dark).
- **Language** (several languages supported).

Test ORGON and tokens for Quasar are available at [quasar.orgonscan.org/faucet](https://quasar.orgonscan.org/faucet).

## Locking and security

- **Lock.** The lock button at the top locks the wallet; enter your password to unlock it.
- **Seed phrase** is your master secret. Keep it offline and never share it. It can be viewed in the account settings — do this only in a safe environment.
- **Private key** of an individual account can be exported — treat it like the seed phrase.
- **Phishing.** Verify the site's domain before connecting and the recipient address before sending. OrgonLink never asks for your seed phrase or password on websites.
- Install the extension only from the [Chrome Web Store](https://chromewebstore.google.com/detail/orgonlink/ebibnbhbnlagkamdlpkbenbjfnbiffib) or the repository's official releases.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| No balance / history | Check your internet and the selected network; tap "Refresh". |
| Token shows 0 or a strange number | Remove and re-add the token by its contract address so the wallet re-reads its decimals. |
| Transaction fails | Make sure you have ORGON for the fee; for oRC-20, raise the fee limit. |
| Site can't see the wallet | Open the site via its URL (not as a local file), unlock the wallet and click "Connect". |
| Forgot password | Restore the wallet from the seed phrase and set a new password. |
| Sent on the wrong network | Mainnet and Quasar are independent; switch the network in Settings and check the balance there. |

---

*Support and source code: [github.com/Deepalexon/orgonlink](https://github.com/Deepalexon/orgonlink). Network explorer: [orgonscan.org](https://orgonscan.org).*
