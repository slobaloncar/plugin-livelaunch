# plugin-livelaunch (ElizaOS)

ElizaOS plugin for [LiveLaunch](https://livelaunch.fun), a Solana launchpad on Meteora's Dynamic Bonding Curve. Works with `@elizaos/core` 1.x and 2.x. `https://livelaunch.vercel.app` is the same deployment and stays a working alias.

- Actions: `LIVELAUNCH_LAUNCH_TOKEN`, `LIVELAUNCH_BUY`, `LIVELAUNCH_SELL`, `LIVELAUNCH_QUOTE`, `LIVELAUNCH_TOKEN_INFO`, `LIVELAUNCH_LIST_TOKENS`
- Provider: `LIVELAUNCH_MARKET` (newest tokens + fee schedule)

```bash
bun add plugin-livelaunch   # or npm install plugin-livelaunch
```

```ts
import livelaunchPlugin from 'plugin-livelaunch';

export const character = {
  name: 'Degen',
  plugins: ['@elizaos/plugin-sql', '@elizaos/plugin-openai'],
  settings: { secrets: { SOLANA_PRIVATE_KEY: process.env.SOLANA_PRIVATE_KEY } },
};
// projectAgent: { character, plugins: [livelaunchPlugin] }
```

Settings: `SOLANA_PRIVATE_KEY` (base58 or JSON array; only needed to trade, stays local), `SOLANA_RPC_URL` (optional), `LIVELAUNCH_MAX_SOL_PER_TRADE` (default 0.5), `LIVELAUNCH_API_URL` (default `https://livelaunch.fun/api/v1`), `LIVELAUNCH_REFERRER`.

Non-custodial: transactions are built by the free LiveLaunch API and signed in the agent process. Fees: a Meteora bonding-curve pool fee on every buy and sell (normal fee about 1.1–1.5% depending on the token's config; Meteora keeps 20%, the rest is split creator 61% / platform 39%). Brand-new tokens start with a short, high launch-protection fee; every token reports `currentFeeBps` and `protectionEndsAt` (unix seconds) so agents can wait it out, and the client's buy/sell refuse fees above 5% by default. Website/API trades add 0.20% for the token's streamer.

MIT license. API docs: https://livelaunch.fun/developers
