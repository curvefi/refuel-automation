import type { ActionFn, Context } from '@tenderly/actions'
import { Contract, JsonRpcProvider, Wallet, formatEther, type ContractTransactionResponse } from 'ethers'
import {
	base as baseConfig,
	ethereum as ethereumConfig,
	gnosis as gnosisConfig,
	polygon as polygonConfig,
	type ChainConfig,
} from './config'

const ZERO_ADDRESS = /^0x0{40}$/i
const PRIVATE_KEY_SECRET = 'KEEPER_PRIVATE_KEY'

// DonationStreamer.EXECUTE_GAS + GAS_RESERVE, what the contract demands per stream, plus
// the fixed cost of the call. The batch is sent with this budget rather than an estimate:
// ethers estimates with no margin and at gasprice 0, so a stream that costs more at
// inclusion than at estimation would revert the batch.
const GAS_PER_STREAM = 600_000n
const GAS_FIXED = 150_000n

// A run that leaves the key this many days or fewer of sending fails with a top-up notice
const WARN_DAYS = 7
// The spending the notice is worked out from: this many days back, today included
const SPEND_DAYS = 7
const DAY_SECONDS = 86_400

// A quiet chain answers eth_maxPriorityFeePerGas with zero and ethers sends what it is told;
// the batch then sits unmined, the run times out, and the next one queues another behind it.
const MIN_PRIORITY_FEE = 1_000_000_000n

// Tenderly kills a run at 30s. A batch not mined by then fails the run rather than passing
// as a success: unmined is exactly the silent stall this keeper exists to catch.
const RECEIPT_TIMEOUT_MS = 20_000

const STREAMER_ABI = [
	'function ready_streams() view returns (uint256[])',
	'function execute_many(uint256[] stream_ids) returns (bool[])',
]

// A node admits a transaction only if the sender can pay gasLimit x maxFeePerGas up front,
// whatever it ends up spending, so that product is what "enough gas money" means. It is about
// eight times what a batch really costs, so a multiple of it on top stalled a key that still
// held months of gas whenever fees rose.
export const gasBudget = (streams: number, maxFeePerGas: bigint) => {
	const gasLimit = GAS_FIXED + GAS_PER_STREAM * BigInt(streams)
	return { gasLimit, required: gasLimit * maxFeePerGas }
}

// One UTC day of a chain's sending: what the batches cost and the highest fee cap one was sent with
export type SpendDay = { day: number; spent: string; peakFee: string }
export type Spending = { days: SpendDay[]; warned?: number }

// The day's batch added to the record, days older than the window dropped
export const recordSpend = (spending: Spending, day: number, spent: bigint, maxFeePerGas: bigint): Spending => {
	const days = spending.days.filter((entry) => entry.day > day - SPEND_DAYS && entry.day !== day)
	const today = spending.days.find((entry) => entry.day === day)
	const peak = today && BigInt(today.peakFee) > maxFeePerGas ? BigInt(today.peakFee) : maxFeePerGas
	days.push({ day, spent: (BigInt(today?.spent ?? 0) + spent).toString(), peakFee: peak.toString() })
	return { ...spending, days }
}

// Days of sending the balance still covers: what is left above one batch at the window's highest
// fee, at the window's daily spending. A key is done when it cannot be admitted at such a fee,
// not when it reaches zero. A day with no batch counts as a day nothing was spent, so a record
// younger than the window reads low for its first week and a chain with a batch a week reads right.
export const runway = (spending: Spending, balance: bigint, streams: number) => {
	const spent = spending.days.reduce((sum, entry) => sum + BigInt(entry.spent), 0n)
	const perDay = spent / BigInt(SPEND_DAYS)
	const peakFee = spending.days.reduce((peak, entry) => (BigInt(entry.peakFee) > peak ? BigInt(entry.peakFee) : peak), 0n)
	const reserve = gasBudget(streams, peakFee).required
	const days = perDay === 0n ? Infinity : balance <= reserve ? 0 : Number(((balance - reserve) * 100n) / perDay) / 100
	return { days, perDay, reserve }
}

// RPC URLs carry API keys and ethers puts the failing URL in the error message, so only the
// error code is logged. Reads only: retrying a send risks broadcasting the batch twice.
const retryRead = async <T>(label: string, call: () => Promise<T>): Promise<T> => {
	let lastError: unknown
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			return await call()
		} catch (error) {
			lastError = error
			const code = (error as { code?: string }).code ?? 'unknown error'
			console.log(`${label} failed (attempt ${attempt}): ${code}`)
			await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
		}
	}
	throw new Error(`${label} failed three times: ${(lastError as { code?: string })?.code ?? 'unknown error'}`)
}

// The fee a batch is sent with, never below the floor, and a cap that leaves room for the
// base fee to climb while the transaction waits.
export const batchFees = (quoted: {
	maxFeePerGas: bigint | null
	maxPriorityFeePerGas?: bigint | null
	gasPrice: bigint | null
}) => {
	const suggested = quoted.maxPriorityFeePerGas ?? 0n
	const maxPriorityFeePerGas = suggested > MIN_PRIORITY_FEE ? suggested : MIN_PRIORITY_FEE
	const ceiling = quoted.maxFeePerGas ?? quoted.gasPrice
	if (ceiling === null) return null
	return { maxPriorityFeePerGas, maxFeePerGas: ceiling + maxPriorityFeePerGas }
}

export type Connection = {
	provider: {
		getBalance(address: string): Promise<bigint>
		getFeeData(): Promise<{
			maxFeePerGas: bigint | null
			maxPriorityFeePerGas?: bigint | null
			gasPrice: bigint | null
		}>
		getTransactionCount(address: string, blockTag: string): Promise<number>
	}
	streamer: {
		ready_streams(): Promise<bigint[]>
		execute_many(ids: bigint[], overrides: object): Promise<ContractTransactionResponse>
	}
	address: string
	// Where the spending record is kept between runs; a run without one sends and gives no notice
	store?: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void> }
	now?: () => number
}

// Amounts in a notice, to five decimals: enough for a gas balance, and a weekly figure worked out by division stays short
const coins = (wei: bigint) => Number(formatEther(wei)).toFixed(5)

// The record is a convenience: a store that fails must cost neither the batch nor a green run
const readSpending = async (connection: Connection, key: string): Promise<Spending> => {
	const stored = (await connection.store?.get(key)) as Spending | null | undefined
	return stored && Array.isArray(stored.days) ? stored : { days: [] }
}

// After a batch: its cost goes on the record, and once a day a key with a week or less of
// sending left says so. Returns the notice to fail the run with, if there is one.
const topUpNotice = async (config: ChainConfig, connection: Connection, spent: bigint, maxFeePerGas: bigint, balance: bigint, streams: number) => {
	if (!connection.store) return null
	const key = `spending:${config.name}`
	try {
		const day = Math.floor((connection.now?.() ?? Date.now() / 1000) / DAY_SECONDS)
		const spending = recordSpend(await readSpending(connection, key), day, spent, maxFeePerGas)
		const left = runway(spending, balance, streams)
		const warn = left.days <= WARN_DAYS && spending.warned !== day
		await connection.store.put(key, warn ? { ...spending, warned: day } : spending)
		console.log(`[${config.name}] ${coins(balance)} left, about ${coins(left.perDay * 7n)} a week: ${left.days === Infinity ? 'no end in sight' : `${left.days.toFixed(1)} days of sending`}`)
		if (!warn) return null
		return (
			`${config.name}: ${connection.address} holds ${coins(balance)}; it spends about ${coins(left.perDay * 7n)} a week ` +
			`and needs ${coins(left.reserve)} to send at this week's highest fee, so about ${left.days.toFixed(1)} days of sending are left: top it up`
		)
	} catch (error) {
		console.log(`[${config.name}] spending record failed: ${(error as { code?: string }).code ?? (error as Error).message}`)
		return null
	}
}

export const sweep = async (config: ChainConfig, connection: Connection) => {
	const { provider, streamer, address } = connection

	// The contract decides what is ready and in which order, rotating the head with the
	// block, so there is nothing to page through and nothing to choose between here.
	const ready = await retryRead('ready_streams', () => streamer.ready_streams())
	// Copied, not sliced: the contract call returns a frozen ethers Result and its slice is
	// frozen too, while encoding the batch writes into the array it is handed.
	const selected = Array.from(ready).slice(0, config.maxBatch)
	if (selected.length === 0) {
		console.log(`[${config.name}] nothing ready`)
		return { ready: 0, submitted: 0 }
	}

	const fees = batchFees(await retryRead('getFeeData', () => provider.getFeeData()))
	if (fees === null) throw new Error(`${config.name}: no fee data`)
	const { gasLimit, required } = gasBudget(selected.length, fees.maxFeePerGas)

	// Sent at the last mined nonce, not the pending one: a predecessor left unmined by a low
	// fee is replaced by this batch instead of having another one queued behind it.
	const nonce = await retryRead('getTransactionCount', () =>
		provider.getTransactionCount(address, 'latest'),
	)

	// Before sending, so a key that cannot pay says so instead of failing as an RPC error.
	// With no bounty this key is the only thing executing streams, and an empty one stalled
	// a live stream for a month unnoticed.
	const balance = await retryRead('getBalance', () => provider.getBalance(address))
	if (balance < required) {
		throw new Error(
			`${config.name}: ${address} holds ${formatEther(balance)}, under the ` +
				`${formatEther(required)} a batch of ${selected.length} streams needs at the current fee`,
		)
	}

	const transaction = await streamer.execute_many(selected, { gasLimit, nonce, ...fees })
	console.log(
		`[${config.name}] sent ${selected.length} of ${ready.length} ready (${selected
			.map((id) => `#${id}`)
			.join(', ')}): ${transaction.hash}`,
	)

	// Not caught: a revert rejects here (ethers throws CALL_EXCEPTION rather than returning
	// a status-0 receipt) and a batch still unmined at the timeout rejects too. Both should
	// fail the run, because a green run is what let the old keeper stall unnoticed.
	const receipt = await transaction.wait(1, RECEIPT_TIMEOUT_MS)

	// The batch is mined; a key about to run dry fails the run all the same, since a failed run
	// is the only thing that sends a notice
	const spent = receipt?.fee ?? 0n
	const notice = await topUpNotice(config, connection, spent, fees.maxFeePerGas, balance - spent, selected.length)
	if (notice) throw new Error(notice)

	return { ready: ready.length, submitted: selected.length, transactionHash: transaction.hash }
}

const connect = async (context: Context, config: ChainConfig): Promise<Connection> => {
	const provider = new JsonRpcProvider(await context.secrets.get(config.rpcSecret))
	const signer = new Wallet(await context.secrets.get(PRIVATE_KEY_SECRET), provider)
	return {
		provider: provider as unknown as Connection['provider'],
		streamer: new Contract(config.streamer, STREAMER_ABI, signer) as unknown as Connection['streamer'],
		address: signer.address,
		// Values are wrapped, so a key Tenderly Storage does not hold reads as null whatever it answers for it
		store: {
			get: async (key) => {
				const raw: unknown = await context.storage.getJson(key)
				return raw !== null && typeof raw === 'object' && 'v' in raw ? (raw as { v: unknown }).v : null
			},
			put: (key, value) => context.storage.putJson(key, { v: value }),
		},
	}
}

const action =
	(config: ChainConfig): ActionFn =>
	async (context) => {
		if (ZERO_ADDRESS.test(config.streamer)) {
			throw new Error(`${config.name}: streamer address is unset`)
		}
		return sweep(config, await connect(context, config))
	}

export const ethereum = action(ethereumConfig)
export const gnosis = action(gnosisConfig)
export const base = action(baseConfig)
export const polygon = action(polygonConfig)
