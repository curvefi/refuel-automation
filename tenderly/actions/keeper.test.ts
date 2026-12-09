import { describe, expect, it } from 'bun:test'
import { Result } from 'ethers'
import { batchFees, gasBudget, recordSpend, runway, sweep, type Connection, type Spending } from './keeper'
import { ethereum } from './config'

type Sent = {
	ids: bigint[]
	overrides: { gasLimit: bigint; nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
}

const connection = (options: {
	ready?: bigint[]
	balance?: bigint
	sent?: Sent[]
	wait?: () => Promise<unknown>
	tip?: bigint | null
	nonce?: number
	fee?: bigint
	store?: Map<string, unknown>
	day?: number
	brokenStore?: boolean
}): Connection => ({
	provider: {
		getBalance: async () => options.balance ?? 10n ** 20n,
		getFeeData: async () => ({
			maxFeePerGas: 1_000_000_000n,
			maxPriorityFeePerGas: options.tip ?? null,
			gasPrice: 1_000_000_000n,
		}),
		// 'latest' is what the keeper asks for; a pending nonce would queue, not replace.
		getTransactionCount: async (_address, blockTag) => (blockTag === 'latest' ? (options.nonce ?? 7) : 99),
	},
	streamer: {
		// A real Result, as the contract returns: it is frozen and so is its slice, while
		// encoding the batch writes into the array it is handed.
		ready_streams: async () => Result.fromItems(options.ready ?? []) as unknown as bigint[],
		execute_many: async (ids, overrides) => {
			options.sent?.push({ ids, overrides: overrides as { gasLimit: bigint } })
			return {
				hash: '0xbatch',
				wait: options.wait ?? (async () => ({ status: 1, fee: options.fee ?? 0n })),
			} as never
		},
	},
	address: '0xkeeper',
	store: options.store && {
		get: async (key) => {
			if (options.brokenStore) throw new Error('storage is down')
			return options.store?.get(key) ?? null
		},
		put: async (key, value) => void options.store?.set(key, value),
	},
	now: () => (options.day ?? DAY) * 86_400 + 3_600,
})

const DAY = 20_800
const GWEI = 1_000_000_000n
// One batch a day at 0.0002 ETH, the fee cap as in the fake connection: 1 gwei quoted plus the 1 gwei tip floor
const DAILY = 200_000_000_000_000n
const week = (upTo: number): Spending => ({
	days: Array.from({ length: 7 }, (_, i) => ({ day: upTo - 6 + i, spent: DAILY.toString(), peakFee: (2n * GWEI).toString() })),
})

describe('the gas budget', () => {
	it('asks for what the contract demands per stream', () => {
		expect(gasBudget(16, 1n).gasLimit).toBe(9_750_000n)
	})

	it('requires the reservation a node makes for the batch and no more', () => {
		// 9.75M gas at 11 gwei is 0.107 ETH. Three times that stalled a key holding 0.04 ETH
		// that had spent 0.01 in two months.
		expect(gasBudget(16, 11_000_000_000n).required).toBe(107_250_000_000_000_000n)
	})
})

describe('the spending record', () => {
	it('adds a second batch of the day to the first and keeps the higher fee', () => {
		const once = recordSpend({ days: [] }, DAY, 5n, 30n)
		const twice = recordSpend(once, DAY, 7n, 20n)
		expect(twice.days).toEqual([{ day: DAY, spent: '12', peakFee: '30' }])
	})

	it('drops days older than a week', () => {
		const next = recordSpend(week(DAY), DAY + 1, DAILY, 2n * GWEI)
		expect(next.days.map((entry) => entry.day)).toEqual([DAY - 5, DAY - 4, DAY - 3, DAY - 2, DAY - 1, DAY, DAY + 1])
	})

	it('counts days without a batch as days nothing was spent', () => {
		const spending: Spending = { days: [week(DAY).days[0], week(DAY).days[6]] }
		expect(runway(spending, 10n ** 18n, 1).perDay).toBe((2n * DAILY) / 7n)
	})

	it('measures what is left above one batch at the highest fee of the week', () => {
		const spending = week(DAY)
		spending.days[3].peakFee = (20n * GWEI).toString()
		const reserve = gasBudget(1, 20n * GWEI).required
		const left = runway(spending, reserve + 10n * DAILY, 1)
		expect(left.reserve).toBe(reserve)
		expect(left.days).toBe(10)
	})

	it('gives a key that spends nothing no end', () => {
		expect(runway({ days: [{ day: DAY, spent: '0', peakFee: '1' }] }, 1n, 1).days).toBe(Infinity)
	})

	it('gives a key under the reserve no days at all', () => {
		expect(runway(week(DAY), 1n, 1).days).toBe(0)
	})
})

describe('the fee a batch is sent with', () => {
	it('lifts a zero suggestion to the floor, so the batch is not left unmined', () => {
		const fees = batchFees({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n, gasPrice: null })
		expect(fees?.maxPriorityFeePerGas).toBe(1_000_000_000n)
		// The cap carries the tip on top of the quote, so the base fee can still climb into it.
		expect(fees?.maxFeePerGas).toBe(2_000_000_000n)
	})

	it('keeps a suggestion that already clears the floor', () => {
		const fees = batchFees({ maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 3_000_000_000n, gasPrice: null })
		expect(fees?.maxPriorityFeePerGas).toBe(3_000_000_000n)
	})
})

describe('a run', () => {
	it('sends nothing when no stream is ready', async () => {
		const sent: Sent[] = []
		const result = await sweep(ethereum, connection({ ready: [], sent }))
		expect(sent).toEqual([])
		expect(result.submitted).toBe(0)
	})

	it('sends the ready ids with the budgeted gas limit', async () => {
		const sent: Sent[] = []
		await sweep(ethereum, connection({ ready: [4n, 5n], sent }))
		expect(sent.length).toBe(1)
		expect(sent[0].ids).toEqual([4n, 5n])
		expect(sent[0].overrides.gasLimit).toBe(gasBudget(2, 1n).gasLimit)
		// ethers writes into this array while encoding, and a Result and its slice are frozen.
		expect(Object.isFrozen(sent[0].ids)).toBe(false)
	})

	it('takes the contract order and sends at most one batch', async () => {
		const sent: Sent[] = []
		const ready = Array.from({ length: 20 }, (_, i) => BigInt(i))
		await sweep(ethereum, connection({ ready, sent }))
		expect(sent[0].ids).toEqual(ready.slice(0, ethereum.maxBatch))
	})

	it('refuses to send when the key cannot cover the reservation', async () => {
		const sent: Sent[] = []
		const thin = gasBudget(2, 2n * GWEI).required - 1n
		expect(sweep(ethereum, connection({ ready: [4n, 5n], balance: thin, sent }))).rejects.toThrow(
			/under the/,
		)
		expect(sent).toEqual([])
	})

	it('sends when the key covers this batch and nothing beyond it', async () => {
		const sent: Sent[] = []
		const exact = gasBudget(2, 2n * GWEI).required
		await sweep(ethereum, connection({ ready: [4n, 5n], balance: exact, sent }))
		expect(sent.length).toBe(1)
	})

	it('sends at the last mined nonce and never below the fee floor', async () => {
		const sent: Sent[] = []
		await sweep(ethereum, connection({ ready: [4n], sent, tip: 0n, nonce: 12 }))
		expect(sent[0].overrides.nonce).toBe(12)
		expect(sent[0].overrides.maxPriorityFeePerGas).toBe(1_000_000_000n)
	})

	it('fails the run when the batch reverts', async () => {
		const reverted = async () => {
			throw Object.assign(new Error('transaction execution reverted'), { code: 'CALL_EXCEPTION' })
		}
		expect(sweep(ethereum, connection({ ready: [4n], wait: reverted }))).rejects.toThrow(/reverted/)
	})

	it('fails the run when the batch is not mined in time', async () => {
		const timeout = async () => {
			throw Object.assign(new Error('wait for transaction timeout'), { code: 'TIMEOUT' })
		}
		expect(sweep(ethereum, connection({ ready: [4n], wait: timeout }))).rejects.toThrow(/timeout/)
	})
})

describe('the top-up notice', () => {
	const reserve = gasBudget(1, 2n * GWEI).required
	const run = (store: Map<string, unknown>, balance: bigint, extra: object = {}) =>
		sweep(ethereum, connection({ ready: [4n], balance, fee: DAILY, store, ...extra }))

	it('stays quiet while more than a week of sending is left', async () => {
		const store = new Map<string, unknown>([['spending:ethereum', week(DAY - 1)]])
		const result = await run(store, reserve + 9n * DAILY)
		expect(result.submitted).toBe(1)
		expect((store.get('spending:ethereum') as Spending).warned).toBeUndefined()
	})

	it('fails the run a week before the key can no longer send, the batch already mined', async () => {
		const store = new Map<string, unknown>([['spending:ethereum', week(DAY - 1)]])
		const sent: Sent[] = []
		// After this batch seven days of batches are left above the reserve
		await expect(run(store, reserve + 8n * DAILY, { sent })).rejects.toThrow(
			/holds 0\.00290; it spends about 0\.00140 a week and needs 0\.00150 to send .* about 7\.0 days of sending are left: top it up/,
		)
		expect(sent.length).toBe(1)
	})

	it('says so once a day', async () => {
		const store = new Map<string, unknown>([['spending:ethereum', week(DAY - 1)]])
		await run(store, reserve + 5n * DAILY).catch(() => undefined)
		const again = await run(store, reserve + 4n * DAILY)
		expect(again.submitted).toBe(1)
		await expect(run(store, reserve + 3n * DAILY, { day: DAY + 1 })).rejects.toThrow(/top it up/)
	})

	it('reads a record of one day as a seventh of that day a day, not as the daily rate', async () => {
		const store = new Map<string, unknown>()
		// One costly batch and no history: seven of them a week would leave under a week
		const result = await run(store, reserve + 7n * DAILY)
		expect(result.submitted).toBe(1)
	})

	it('records what the batch cost and the fee it was sent with', async () => {
		const store = new Map<string, unknown>()
		await run(store, 10n ** 18n)
		expect(store.get('spending:ethereum')).toEqual({
			days: [{ day: DAY, spent: DAILY.toString(), peakFee: (2n * GWEI).toString() }],
		})
	})

	it('sends and passes when the record cannot be read', async () => {
		const sent: Sent[] = []
		const result = await run(new Map(), reserve + 2n * DAILY, { sent, brokenStore: true })
		expect(sent.length).toBe(1)
		expect(result.submitted).toBe(1)
	})

	it('sends and passes without a store', async () => {
		const result = await sweep(ethereum, connection({ ready: [4n], balance: reserve + DAILY, fee: DAILY }))
		expect(result.submitted).toBe(1)
	})
})
