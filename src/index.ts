/**
 * ElizaOS plugin for LiveLaunch (works with @elizaos/core 1.x and 2.x).
 *
 * Actions: LIVELAUNCH_LAUNCH_TOKEN, LIVELAUNCH_BUY, LIVELAUNCH_SELL, LIVELAUNCH_QUOTE,
 *          LIVELAUNCH_TOKEN_INFO, LIVELAUNCH_LIST_TOKENS
 * Provider: LIVELAUNCH_MARKET (newest launches + fee schedule in the agent's context)
 *
 * Settings: SOLANA_PRIVATE_KEY (optional, needed to trade), SOLANA_RPC_URL,
 *           LIVELAUNCH_API_URL (default https://livelaunch.fun/api/v1),
 *           LIVELAUNCH_MAX_SOL_PER_TRADE (default 0.5).
 */
import type { Action, HandlerCallback, IAgentRuntime, Memory, Plugin, Provider, State } from '@elizaos/core';
import { Connection, Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { LiveLaunchClient, type TokenSummary } from 'livelaunch-sdk';

type Params = Record<string, unknown>;

/** Canonical LiveLaunch API. livelaunch.vercel.app/api/v1 is the same deployment and stays a working alias. */
const DEFAULT_API_URL = 'https://livelaunch.fun/api/v1';

const setting = (runtime: IAgentRuntime, key: string): string | undefined => {
    const v = runtime.getSetting(key);
    return v === null || v === undefined || v === '' ? undefined : String(v);
};

const clients = new WeakMap<object, LiveLaunchClient>();
function client(runtime: IAgentRuntime) {
    let c = clients.get(runtime);
    if (!c) {
        const rpc = setting(runtime, 'SOLANA_RPC_URL');
        c = new LiveLaunchClient({ apiUrl: setting(runtime, 'LIVELAUNCH_API_URL') ?? DEFAULT_API_URL, connection: rpc ? new Connection(rpc, 'confirmed') : undefined, clientName: 'elizaos' });
        clients.set(runtime, c);
    }
    return c;
}

function wallet(runtime: IAgentRuntime): Keypair {
    const raw = setting(runtime, 'SOLANA_PRIVATE_KEY') ?? setting(runtime, 'WALLET_PRIVATE_KEY');
    if (!raw) throw new Error('Set SOLANA_PRIVATE_KEY in the agent settings to trade on LiveLaunch.');
    const bytes = raw.trim().startsWith('[') ? Uint8Array.from(JSON.parse(raw) as number[]) : bs58.decode(raw.trim());
    return Keypair.fromSecretKey(bytes);
}

const maxSol = (runtime: IAgentRuntime) => Number(setting(runtime, 'LIVELAUNCH_MAX_SOL_PER_TRADE') ?? 0.5);

const MINT_RE = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/;

/** Parameters from the planner (2.x `options.parameters`), message content, or the message text. */
function params(message: Memory, options: unknown): Params {
    const o = (options ?? {}) as Params;
    const fromOptions = (o.parameters as Params | undefined) ?? o;
    const content = (message.content ?? {}) as Params;
    const text = typeof content.text === 'string' ? content.text : '';
    const merged: Params = { ...content, ...fromOptions };
    if (!merged.mint) merged.mint = text.match(MINT_RE)?.[0];
    if (merged.amount === undefined) {
        const m = text.replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, ' ').match(/(?:^|\s)(\d+(?:\.\d+)?)\s*(sol|%|percent)?/i);
        if (m) {
            if (m[2] && /%|percent/i.test(m[2])) merged.percent ??= Number(m[1]);
            else merged.amount = Number(m[1]);
        }
    }
    return merged;
}

const num = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const fmt = (n: number, d = 4) => (Math.abs(n) >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 0 }) : n.toFixed(d));

async function reply(callback: HandlerCallback | undefined, text: string, data?: Params) {
    await callback?.({ text, ...(data ? { data } : {}) } as never);
}

function result(success: boolean, text: string, data?: Params) {
    return { success, text, ...(data ? { data } : {}) } as never;
}

function action(def: {
    name: string;
    similes: string[];
    description: string;
    needsWallet?: boolean;
    parameters?: { name: string; description: string; required?: boolean; type: 'string' | 'number' }[];
    examples: [string, string][];
    run: (runtime: IAgentRuntime, p: Params) => Promise<{ text: string; data?: Params }>;
}): Action {
    return {
        name: def.name,
        similes: def.similes,
        description: def.description,
        // 2.x planners read `parameters`; 1.x ignores it.
        ...(def.parameters ? { parameters: def.parameters.map((p) => ({ name: p.name, description: p.description, required: p.required ?? false, schema: { type: p.type } })) } : {}),
        validate: async (runtime: IAgentRuntime) => !def.needsWallet || !!(setting(runtime, 'SOLANA_PRIVATE_KEY') ?? setting(runtime, 'WALLET_PRIVATE_KEY')),
        handler: async (runtime: IAgentRuntime, message: Memory, _state?: State, options?: unknown, callback?: HandlerCallback) => {
            try {
                const out = await def.run(runtime, params(message, options));
                await reply(callback, out.text, out.data);
                return result(true, out.text, out.data);
            } catch (e) {
                const text = `LiveLaunch: ${e instanceof Error ? e.message : String(e)}`;
                await reply(callback, text);
                return result(false, text);
            }
        },
        examples: def.examples.map(([user, agent]) => [
            { name: '{{user1}}', content: { text: user } },
            { name: '{{agentName}}', content: { text: agent, actions: [def.name] } },
        ]),
    } as unknown as Action;
}

const requireMint = (p: Params) => {
    if (typeof p.mint !== 'string' || !MINT_RE.test(p.mint)) throw new Error('Which token? Give me the LiveLaunch mint address.');
    return p.mint;
};

export const listTokensAction = action({
    name: 'LIVELAUNCH_LIST_TOKENS',
    similes: ['LIVELAUNCH_NEW_TOKENS', 'LIVELAUNCH_TRENDING', 'NEW_LAUNCHES_LIVELAUNCH'],
    description: 'List the newest LiveLaunch tokens (or by market cap / curve progress).',
    parameters: [
        { name: 'limit', description: 'How many (1-25)', type: 'number' },
        { name: 'sort', description: 'new | marketCap | progress', type: 'string' },
    ],
    examples: [['What launched on LiveLaunch today?', 'Here are the newest LiveLaunch tokens…']],
    run: async (runtime, p) => {
        const limit = Math.min(25, Math.max(1, num(p.limit) ?? 5));
        const sort = ['new', 'marketCap', 'progress'].includes(String(p.sort)) ? (p.sort as 'new') : 'new';
        const { tokens } = await client(runtime).listTokens({ limit, sort });
        const lines = tokens.map((t: TokenSummary) => `• $${t.symbol} (${t.name}) mcap ${fmt(t.marketCapSol, 2)} SOL, curve ${(t.curveProgress * 100).toFixed(1)}% — ${t.mint}`);
        return { text: lines.length ? `LiveLaunch tokens:\n${lines.join('\n')}` : 'No LiveLaunch tokens yet.', data: { tokens } };
    },
});

export const tokenInfoAction = action({
    name: 'LIVELAUNCH_TOKEN_INFO',
    similes: ['LIVELAUNCH_TOKEN', 'LIVELAUNCH_MARKET_CAP', 'CHECK_LIVELAUNCH_TOKEN'],
    description: 'Look up a LiveLaunch token by mint: price, market cap, bonding-curve progress, current fee and launch protection.',
    parameters: [{ name: 'mint', description: 'Token mint address', required: true, type: 'string' }],
    examples: [['Info on 6dEbVEN3PpcKRPMKiTpifW35gkUnWVVqvGdexJ64EVDJ', 'Terminator ($T200): market cap 30 SOL…']],
    run: async (runtime, p) => {
        const t = await client(runtime).getToken(requireMint(p));
        const lp = t.fees.launchProtection;
        const text =
            `${t.name} ($${t.symbol}): price ${t.priceSol.toExponential(3)} SOL, market cap ${fmt(t.marketCapSol, 2)} SOL, ` +
            `curve ${(t.curveProgress * 100).toFixed(2)}%${t.isMigrated ? ' (graduated)' : ''}. Fee now ${t.fees.currentFeePct}%` +
            `${lp.active ? ` (launch protection, ${lp.secondsRemaining}s left)` : ''}. ${t.url}`;
        return { text, data: { token: t } };
    },
});

export const quoteAction = action({
    name: 'LIVELAUNCH_QUOTE',
    similes: ['LIVELAUNCH_PRICE_QUOTE', 'QUOTE_LIVELAUNCH_TRADE'],
    description: 'Quote a LiveLaunch buy (amount in SOL) or sell (amount in tokens).',
    parameters: [
        { name: 'mint', description: 'Token mint', required: true, type: 'string' },
        { name: 'side', description: 'buy or sell', required: true, type: 'string' },
        { name: 'amount', description: 'SOL for buy, tokens for sell', required: true, type: 'number' },
    ],
    examples: [['How many tokens does 0.1 SOL buy of 6dEbVEN3PpcKRPMKiTpifW35gkUnWVVqvGdexJ64EVDJ?', '0.1 SOL buys about 3,279,264 T200…']],
    run: async (runtime, p) => {
        const side = String(p.side ?? 'buy').toLowerCase() === 'sell' ? 'sell' : 'buy';
        const amount = num(p.amount);
        if (!amount || amount <= 0) throw new Error('How much? Give an amount (SOL for buys, tokens for sells).');
        const q = await client(runtime).quote({ mint: requireMint(p), side, amount, slippageBps: num(p.slippageBps) });
        const text = side === 'buy'
            ? `${amount} SOL buys about ${fmt(q.expectedOutUi, 2)} tokens (min ${fmt(q.minOutUi, 2)}), fee ${q.poolFee.pct}%, impact ${q.priceImpactPct}%.`
            : `${fmt(amount, 2)} tokens sell for about ${fmt(q.expectedOutUi, 6)} SOL (min ${fmt(q.minOutUi, 6)}), fee ${q.poolFee.pct}%.`;
        return { text, data: { quote: q } };
    },
});

export const buyAction = action({
    name: 'LIVELAUNCH_BUY',
    similes: ['BUY_LIVELAUNCH_TOKEN', 'APE_LIVELAUNCH'],
    description: 'Buy a LiveLaunch token with SOL from the agent wallet (capped by LIVELAUNCH_MAX_SOL_PER_TRADE).',
    needsWallet: true,
    parameters: [
        { name: 'mint', description: 'Token mint', required: true, type: 'string' },
        { name: 'amount', description: 'SOL to spend', required: true, type: 'number' },
    ],
    examples: [['Buy 0.05 SOL of 6dEbVEN3PpcKRPMKiTpifW35gkUnWVVqvGdexJ64EVDJ', 'Bought ~1.6M T200 for 0.05 SOL. Tx: …']],
    run: async (runtime, p) => {
        const sol = num(p.solAmount ?? p.amount);
        if (!sol || sol <= 0) throw new Error('How much SOL should I spend?');
        if (sol > maxSol(runtime)) throw new Error(`That is above my ${maxSol(runtime)} SOL per-trade limit.`);
        const r = await client(runtime).buy(wallet(runtime), requireMint(p), sol, num(p.slippageBps));
        return { text: `Bought ~${fmt(r.quote.expectedOutUi, 2)} tokens for ${sol} SOL (fee ${r.quote.poolFee.pct}%). ${r.explorer}`, data: { ...r } };
    },
});

export const sellAction = action({
    name: 'LIVELAUNCH_SELL',
    similes: ['SELL_LIVELAUNCH_TOKEN', 'DUMP_LIVELAUNCH', 'TAKE_PROFIT_LIVELAUNCH'],
    description: 'Sell a LiveLaunch token for SOL: a token amount, or a percent of the agent balance.',
    needsWallet: true,
    parameters: [
        { name: 'mint', description: 'Token mint', required: true, type: 'string' },
        { name: 'percent', description: 'Percent of balance to sell (1-100)', type: 'number' },
        { name: 'tokenAmount', description: 'Exact tokens to sell', type: 'number' },
    ],
    examples: [['Sell 50% of 6dEbVEN3PpcKRPMKiTpifW35gkUnWVVqvGdexJ64EVDJ', 'Sold for ~0.024 SOL. Tx: …']],
    run: async (runtime, p) => {
        const percent = num(p.percent);
        const tokenAmount = num(p.tokenAmount ?? (percent === undefined ? p.amount : undefined));
        if (!percent && !tokenAmount) throw new Error('How much should I sell (tokens or % of balance)?');
        const r = await client(runtime).sell(wallet(runtime), requireMint(p), percent ? { percent } : (tokenAmount as number), num(p.slippageBps));
        return { text: `Sold for ~${fmt(r.quote.expectedOutUi, 6)} SOL. ${r.explorer}`, data: { ...r } };
    },
});

export const launchTokenAction = action({
    name: 'LIVELAUNCH_LAUNCH_TOKEN',
    similes: ['LAUNCH_TOKEN_LIVELAUNCH', 'CREATE_LIVELAUNCH_TOKEN', 'DEPLOY_MEMECOIN_LIVELAUNCH'],
    description:
        'Launch a new token on LiveLaunch from the agent wallet (~0.035 SOL). Needs name, symbol and an https imageUrl; optional description, initialBuySol (first buy in the same transaction at the normal fee, before launch protection).',
    needsWallet: true,
    parameters: [
        { name: 'name', description: 'Token name (≤32)', required: true, type: 'string' },
        { name: 'symbol', description: 'Ticker (≤10)', required: true, type: 'string' },
        { name: 'imageUrl', description: 'https image URL', required: true, type: 'string' },
        { name: 'description', description: 'Short description', type: 'string' },
        { name: 'initialBuySol', description: 'Creator first buy in SOL', type: 'number' },
        { name: 'streamUrl', description: 'Live stream link', type: 'string' },
    ],
    examples: [['Launch "Agent Coin" $AGENT with image https://example.com/a.png and buy 0.05 SOL', 'Launched $AGENT: https://livelaunch.fun/launch/…']],
    run: async (runtime, p) => {
        const name = typeof p.name === 'string' ? p.name : undefined;
        const symbol = typeof p.symbol === 'string' ? p.symbol : undefined;
        const imageUrl = typeof p.imageUrl === 'string' ? p.imageUrl : typeof p.image === 'string' ? p.image : undefined;
        if (!name || !symbol || !imageUrl) throw new Error('To launch I need a name, a symbol and an https image URL.');
        const initialBuySol = num(p.initialBuySol);
        if (initialBuySol && initialBuySol > maxSol(runtime)) throw new Error(`Initial buy is above my ${maxSol(runtime)} SOL limit.`);
        const r = await client(runtime).launch(wallet(runtime), {
            name,
            symbol,
            imageUrl,
            description: typeof p.description === 'string' ? p.description : undefined,
            streamUrl: typeof p.streamUrl === 'string' ? p.streamUrl : undefined,
            initialBuySol,
        }, { referrer: setting(runtime, 'LIVELAUNCH_REFERRER') });
        return { text: `Launched $${symbol.toUpperCase()}: ${r.url} (tx ${r.explorer})`, data: { ...r } };
    },
});

export const marketProvider = {
    name: 'LIVELAUNCH_MARKET',
    description: 'Newest LiveLaunch tokens and the current launch-protection fee schedule',
    dynamic: true,
    get: async (runtime: IAgentRuntime) => {
        try {
            const c = client(runtime);
            const [{ tokens }, fees] = await Promise.all([c.listTokens({ limit: 5 }), c.fees()]);
            const text =
                `LiveLaunch (Solana launchpad): new tokens start at ${fees.startFeePct}% fee, dropping to ${fees.normalFeePct}% after ${fees.launchProtection.durationSeconds}s.\n` +
                tokens.map((t) => `$${t.symbol} ${t.mint} mcap ${fmt(t.marketCapSol, 2)} SOL curve ${(t.curveProgress * 100).toFixed(1)}%`).join('\n');
            return { text, values: { livelaunchTokens: tokens.length }, data: { tokens, fees } };
        } catch (e) {
            return { text: `LiveLaunch market unavailable: ${e instanceof Error ? e.message : String(e)}` };
        }
    },
} as unknown as Provider;

export const livelaunchPlugin = {
    name: 'livelaunch',
    description: 'Launch, buy, sell, quote and track tokens on LiveLaunch (Solana, Meteora bonding curve).',
    actions: [launchTokenAction, buyAction, sellAction, quoteAction, tokenInfoAction, listTokensAction],
    providers: [marketProvider],
} as Plugin;

export default livelaunchPlugin;
