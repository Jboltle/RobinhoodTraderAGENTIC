import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { UseQueryResult } from '@tanstack/react-query'

import {
  disconnectBroker,
  fetchBrokerStatus,
  fetchCallers,
  fetchPortfolio,
  fetchSettings,
  setTradingEnabled,
  type BrokerStatus,
  type Caller,
  type LadderLevel,
  type TradeSettings,
  type TradeSettingsInput,
} from '../lib/api'
import { AccountBadge } from '../components/AccountMenu'
import { CallerAvatar } from '../components/callers/CallerAvatar'
import { FollowingSummary } from '../components/callers/FollowingSummary'
import { TrimLadder } from '../components/book/TrimLadder'
import { ConnectDialog } from '../components/ConnectDialog'
import {
  ACCOUNTS_QUERY_KEY,
  CONNECT_A_BROKER_LABEL,
  connectControl,
  connectsThroughRobinhood,
  selectedAccount,
  useAccounts,
  useViewedAccountId,
  viewedAccountConnected,
  type ListedAccount,
} from '../lib/accounts'
import { cacheSavedSettings, saveSettings } from '../lib/settingsSync'
import { useFollowingDraft, type FollowingDraft } from '../lib/useFollowingDraft'

export const Route = createFileRoute('/settings')({
  component: SettingsPage,
  ssr: false,
})

function SettingsPage() {
  // The form initializes from the viewed account's saved settings; saving
  // needs the trader anyway, so an unreachable trader is a hard error here.
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  })
  // Undefined only when the account list could not be read.
  const accounts = useAccounts()
  const account = selectedAccount(accounts.data)

  if (settings.isPending || accounts.isPending) {
    return (
      <div className="rounded-xl border border-ink-600 bg-ink-800 px-4 py-6 text-center text-sm text-ink-400">
        Loading settings…
      </div>
    )
  }
  if (settings.isError) {
    return (
      <div className="rounded-xl border border-ink-600 bg-ink-800 px-4 py-6 text-center text-sm text-loss">
        Failed to load settings: {(settings.error as Error).message}
      </div>
    )
  }
  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <BrokerSection account={account} />
      <TradingSection settings={settings.data} />
      {/* Keyed by account: the form keeps what was typed in local state, and
          one account's values must never be left on screen to be saved onto
          another. */}
      <SettingsForm
        key={account?.id}
        account={account}
        initial={settings.data}
        defaults={settings.data}
      />
    </div>
  )
}

// =============================================================================
// The viewed account's connection
// =============================================================================

/** What the page calls the account when the list could not be read. */
const UNNAMED_ACCOUNT = 'Account'

/**
 * Connection status plus the manual recovery actions. Reconnect always forces
 * a fresh session server-side, so it also unwedges a connection the status
 * still calls healthy: saved authorization is retried first, and the
 * authorize-and-paste dialog only appears when Robinhood no longer accepts it.
 *
 * Connect and Reconnect are the Robinhood login, so they show while the
 * Robinhood account is the one being viewed. A sign-in that may connect
 * other brokers gets "Connect a broker" (the chooser) from whichever account
 * is not connected.
 *
 * Disconnect ends trading for whichever account is being viewed.
 */
function BrokerSection({ account }: { account: ListedAccount | undefined }) {
  const queryClient = useQueryClient()
  const accountId = useViewedAccountId()
  const label = account?.label ?? UNNAMED_ACCOUNT
  const isRobinhood = connectsThroughRobinhood(account)
  const accounts = useAccounts()
  // Kept fresh by ConnectBanner's poll (mounted on every page); this query
  // just subscribes to the same cache entry.
  const status = useQuery<BrokerStatus>({
    queryKey: ['broker-status'],
    queryFn: fetchBrokerStatus,
    retry: false,
  })
  const [dialogOpen, setDialogOpen] = useState(false)

  const disconnect = useMutation({
    mutationFn: () => disconnectBroker(accountId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['broker-status'] })
      void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY })
    },
  })

  const connection = viewedAccountConnected(accounts.data, status.data)
  const connected = connection === true
  const opensChooser = !connected && connectControl(accounts.data) === 'chooser'

  return (
    <FormSection title={`${label} connection`}>
      <div className="flex items-center gap-2.5">
        <span
          className={`size-2 rounded-full ${connected ? 'bg-gain' : 'animate-pulse bg-warn'}`}
        />
        <span className="text-sm font-medium text-white">
          {connection === undefined && status.isPending
            ? 'Checking…'
            : connected
              ? 'Connected'
              : 'Not connected'}
        </span>
      </div>

      <p className="-mt-1 text-xs leading-relaxed text-ink-400">
        Trading and live account data stop when this connection breaks.
        {isRobinhood &&
          ' Reconnect retries with your saved authorization and only asks you to authorize again when Robinhood no longer accepts it.'}
      </p>

      <div className="flex flex-wrap items-center gap-3">
        {(isRobinhood || opensChooser) && (
          <button
            type="button"
            onClick={() => setDialogOpen(true)}
            className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-ink-900 transition-colors hover:bg-brand/80"
          >
            {connected ? 'Reconnect' : opensChooser ? CONNECT_A_BROKER_LABEL : 'Connect'}
          </button>
        )}
        {connected && (
          <button
            type="button"
            disabled={disconnect.isPending}
            onClick={() => {
              if (
                window.confirm(
                  `Disconnect ${label}? Trading stops until you connect again.`,
                )
              )
                disconnect.mutate()
            }}
            className="rounded-lg border border-ink-600 px-4 py-2 text-sm text-ink-400 transition-colors hover:border-loss/40 hover:text-loss disabled:opacity-50"
          >
            {disconnect.isPending ? 'Disconnecting…' : 'Disconnect'}
          </button>
        )}
        {disconnect.isError && (
          <span className="text-xs text-loss">
            {(disconnect.error as Error).message}
          </span>
        )}
      </div>

      <ConnectDialog
        open={dialogOpen}
        force={connected}
        onClose={() => setDialogOpen(false)}
      />
    </FormSection>
  )
}

/**
 * The switch for buying. It works at once and apart from the form, so turning
 * it off never waits for, or saves, half-edited settings.
 */
function copiesCallerExits(exitMode: TradeSettings['exitMode']): boolean {
  return exitMode === 'caller' || exitMode === 'both'
}

function TradingSection({ settings }: { settings: TradeSettings }) {
  const queryClient = useQueryClient()
  const accountId = useViewedAccountId()
  const { tradingEnabled } = settings
  const needsTrim = copiesCallerExits(settings.exitMode) && settings.closeOrTrimPct === null
  const change = useMutation({
    mutationFn: (enabled: boolean) => setTradingEnabled(enabled, accountId),
    onSuccess: (saved) => cacheSavedSettings(queryClient, saved, accountId),
    onError: () => void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY }),
  })

  return (
    <FormSection title="Trading">
      <div className="flex items-center gap-3">
        <button
          type="button"
          role="switch"
          aria-checked={tradingEnabled}
          aria-label="Trading"
          disabled={change.isPending}
          onClick={() => change.mutate(!tradingEnabled)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50 ${tradingEnabled ? 'bg-brand' : 'bg-ink-600'}`}
        >
          <span
            className={`absolute top-0.5 left-0.5 size-5 rounded-full bg-white transition-transform ${tradingEnabled ? 'translate-x-5' : ''}`}
          />
        </button>
        <span className="text-sm font-medium text-white">{tradingEnabled ? 'On' : 'Off'}</span>
      </div>
      <p className="-mt-1 text-xs leading-relaxed text-ink-400">
        {tradingEnabled
          ? 'This account buys callouts from the Callers you follow.'
          : 'This account buys nothing new. Exits and Max Loss keep running.'}
      </p>
      {settings.entryPct === null && <p className="text-xs text-warn">Next: set an entry amount.</p>}
      {needsTrim && (
        <p className="text-xs text-warn">
          Next: in Exits, set how much each trim sells (%). Trading cannot turn on until that is saved
          while this account copies its Callers&apos; exits.
        </p>
      )}
      {change.isError && (
        <p role="alert" className="text-xs text-loss">
          {change.error.message}
        </p>
      )}
    </FormSection>
  )
}

/** Mirrors MAX_SLIPPAGE_PCT in server/src/shared/types.ts, which enforces it. */
const MAX_SLIPPAGE_PCT = 10
/** Mirror the defaults of TradeSettingsSchema there: what a field left blank is saved as. */
const DEFAULT_MAX_SINGLE_CONTRACT_PCT = 5
const DEFAULT_EXIT_MODE: TradeSettings['exitMode'] = 'caller'

function SettingsForm({
  account,
  initial,
  defaults,
}: {
  account: ListedAccount | undefined
  initial: TradeSettings
  defaults: TradeSettings
}) {
  // Following is edited apart from the rest: the Callers page saves it too, so
  // the copy this form opened with must never be written back.
  const [form, setForm] = useState<SettingsFormValues>(() => formValues(initial))
  const callers = useQuery({ queryKey: ['callers'], queryFn: fetchCallers })
  const following = useFollowingDraft(defaults.followedCallerIds, callers.data)
  const queryClient = useQueryClient()
  const accountId = useViewedAccountId()

  const mutation = useMutation({
    mutationFn: (settings: SettingsFormValues) =>
      following.hasChanges
        ? saveSettings(settings, accountId, following.change)
        : saveSettings(settings, accountId),
    onSuccess: async (saved) => {
      await cacheSavedSettings(queryClient, saved, accountId)
      following.discard()
    },
    // A save is refused when another tab has switched accounts: reading the
    // list again brings this page onto the account now selected.
    onError: () => void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY }),
  })

  const set = <K extends keyof SettingsFormValues>(
    key: K,
    value: SettingsFormValues[K],
  ) => setForm((f) => ({ ...f, [key]: value }))

  // Placeholder showing the value currently in effect for this account.
  const ph = (key: keyof TradeSettings): string =>
    `current: ${Array.isArray(defaults[key]) ? (defaults[key] as string[]).join(',') : String(defaults[key])}`

  const exitMode = form.exitMode ?? DEFAULT_EXIT_MODE

  return (
    <form
      className="flex max-w-2xl flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault()
        // JSON.stringify drops undefined fields, so only explicitly set
        // values reach the session state; the rest fall through to defaults.
        mutation.mutate(form)
      }}
    >
      <header>
        <h1 className="flex flex-wrap items-center gap-3 text-2xl font-semibold text-white">
          Trade Settings
          {account && (
            <span className="flex items-center gap-2 text-base font-medium text-ink-400">
              {account.label}
              <AccountBadge isPaper={account.isPaper} />
            </span>
          )}
        </h1>
        <p className="mt-2 text-sm text-ink-400">
          These apply to {account ? account.label : 'this account'} only, and
          to every callout from the next one onwards. Blank fields fall back to
          the built-in default.
        </p>
      </header>

      <CallersSection callers={callers} draft={following} disabled={mutation.isPending} />

      <FormSection title="Execution">
        <SelectField
          label="Execution mode"
          value={form.executionMode}
          options={['immediate', 'approval']}
          placeholder={ph('executionMode')}
          onChange={(v) => set('executionMode', v)}
        />
      </FormSection>

      <FormSection title="Callouts with no price">
        <p className="-mt-2 text-xs leading-relaxed text-ink-400">
          Some callouts say what to buy but not at what price. Skip them, or buy
          at the live price. Slippage is how far above the live price you will
          pay. It applies only to buys with no stated price: a callout that
          states one is bought at that price or better. With no live price,
          nothing is bought.
        </p>
        <SelectField
          label="When a callout states no price"
          value={form.buyUnpricedCallouts === undefined ? undefined : String(form.buyUnpricedCallouts)}
          options={['false', 'true']}
          labels={{ false: 'Skip it', true: 'Buy at the live price' }}
          placeholder="default: skip it"
          onChange={(v) => set('buyUnpricedCallouts', v === undefined ? undefined : v === 'true')}
        />
        <NumberField
          label="Slippage (%), for buys with no stated price"
          value={form.slippagePct}
          onChange={(v) => set('slippagePct', v)}
          placeholder="default: 5"
          min={0}
          max={MAX_SLIPPAGE_PCT}
          step={0.25}
        />
      </FormSection>

      <FormSection title="Entry amount">
        <NumberField
          label="Use this much of your buying power per trade (%)"
          value={form.entryPct ?? undefined}
          onChange={(v) => set('entryPct', v ?? null)}
          placeholder="not set yet"
          min={0}
          max={100}
          step={0.25}
        />
        <EntryAmountHint
          entryPct={form.entryPct ?? null}
          maxSingleContractPct={form.maxSingleContractPct ?? DEFAULT_MAX_SINGLE_CONTRACT_PCT}
          accountLabel={account?.label ?? UNNAMED_ACCOUNT}
        />
        <p className="text-xs leading-relaxed text-ink-400">
          The same for stocks and options. A size, a share or contract count or a
          dollar amount the Caller states is ignored.
        </p>
        <NumberField label="Skip an options trade if one contract alone costs more than (% of buying power)" value={form.maxSingleContractPct} onChange={(v) => set('maxSingleContractPct', v)} placeholder={ph('maxSingleContractPct')} min={0} max={100} step={0.5} />
      </FormSection>

      <FormSection title="Risky callouts">
        <p className="-mt-2 text-xs leading-relaxed text-ink-400">
          Callouts a Caller marks as risky, such as lottos, are skipped unless you
          allow them. An allowed one still uses your entry amount, but never costs
          more than the limit you set here. With both limits set, the lower counts.
        </p>
        <SelectField
          label="When a callout is risky"
          value={form.allowRiskyTrades === undefined ? undefined : String(form.allowRiskyTrades)}
          options={['false', 'true']}
          labels={{ false: 'Skip it', true: 'Buy, up to my limit' }}
          placeholder="default: skip it"
          onChange={(v) => set('allowRiskyTrades', v === undefined ? undefined : v === 'true')}
        />
        {form.allowRiskyTrades === true && (
          <div className="grid grid-cols-2 gap-3">
            <NumberField label="Most one risky trade may cost (% of the account)" value={form.riskyMaxPct ?? undefined} onChange={(v) => set('riskyMaxPct', v ?? null)} placeholder="not set" min={0} max={100} step={0.25} />
            <NumberField label="Most one risky trade may cost ($)" value={form.riskyMaxUsd ?? undefined} onChange={(v) => set('riskyMaxUsd', v ?? null)} placeholder="not set" min={0} step={1} />
          </div>
        )}
      </FormSection>

      <FormSection title="Limits & cooldowns">
        <NumberField label="Max trades per day" value={form.maxTradesPerDay} onChange={(v) => set('maxTradesPerDay', v)} placeholder={ph('maxTradesPerDay')} min={0} step={1} />
        <NumberField label="Per-ticker cooldown (seconds)" value={form.cooldownSeconds} onChange={(v) => set('cooldownSeconds', v)} placeholder={ph('cooldownSeconds')} min={0} step={1} />
      </FormSection>

      <FormSection title="Daily loss limit">
        <p className="-mt-2 text-xs leading-relaxed text-ink-400">
          Once today&apos;s realized loss reaches either limit, this account opens no new
          positions until tomorrow. Exits, targets and Max Loss keep running. The percent is
          of the buying power the account had at its first entry of the day. Losses count
          when a position is sold, not while it is open. Blank is off.
        </p>
        <NumberField
          label="Daily loss limit (%)"
          value={form.maxDailyLossPct ?? undefined}
          onChange={(v) => set('maxDailyLossPct', v === 0 ? null : v ?? null)}
          placeholder={defaults.maxDailyLossPct == null ? 'off' : ph('maxDailyLossPct')}
          min={0}
          max={100}
          step={0.5}
        />
        <NumberField
          label="Daily loss limit ($)"
          value={form.maxDailyLossUsd ?? undefined}
          onChange={(v) => set('maxDailyLossUsd', v === 0 ? null : v ?? null)}
          placeholder={defaults.maxDailyLossUsd == null ? 'off' : ph('maxDailyLossUsd')}
          min={0}
          step={50}
        />
      </FormSection>

      <FormSection title="Exits">
        <p className="-mt-2 text-xs leading-relaxed text-ink-400">
          Copy each Caller&apos;s trims, sell at your own targets, or do both. A
          Caller&apos;s full close still closes whatever you have left from that
          Caller. Your own targets need a Max Loss.
        </p>
        <SelectField
          label="How positions are sold"
          value={form.exitMode}
          options={['caller', 'ladder', 'both'] as const}
          labels={{
            caller: "Copy each Caller's exits",
            ladder: 'Use my own exits',
            both: 'Both, whichever comes first',
          }}
          placeholder={ph('exitMode')}
          onChange={(v) => set('exitMode', v)}
        />
        {exitMode !== 'ladder' && (
          <NumberField
            label="Each trim sells this much of what's left (%)"
            value={form.closeOrTrimPct ?? undefined}
            onChange={(v) => set('closeOrTrimPct', v ?? null)}
            placeholder="not set yet"
            min={0}
            max={100}
            step={1}
          />
        )}
        {exitMode !== 'caller' && (
          <TrimTargets
            levels={form.trimLevels ?? defaults.trimLevels ?? DEFAULT_TRIM_LEVELS}
            onChange={(levels) => set('trimLevels', levels)}
          />
        )}
      </FormSection>

      <FormSection title="Max loss">
        <p className="-mt-2 text-xs leading-relaxed text-ink-400">
          Closes that one open position when either limit is hit — a losing
          NVDA call does not touch anything else. Stock loss is{' '}
          <em>(entry − mark) × shares</em>. Options loss is{' '}
          <em>(entry − mark) × 100 × contracts</em>. Blank is off. With a
          percent set, the fill rests a stop at the broker for that drop. The
          stop holds the contracts until it is cancelled, so another sell waits
          on that cancel.
        </p>
        <NumberField
          label="Max loss (%)"
          value={form.maxLossPct ?? undefined}
          onChange={(v) => set('maxLossPct', v === 0 ? null : v ?? null)}
          placeholder={defaults.maxLossPct == null ? 'off' : ph('maxLossPct')}
          min={0}
          max={100}
          step={1}
        />
        <NumberField
          label="Max loss ($)"
          value={form.maxLossUsd ?? undefined}
          onChange={(v) => set('maxLossUsd', v === 0 ? null : v ?? null)}
          placeholder={defaults.maxLossUsd == null ? 'off' : ph('maxLossUsd')}
          min={0}
          step={1}
        />
      </FormSection>

      <FormSection title="Tickers">
        <TickerListField label="Allowed tickers (comma-separated, * = any)" value={form.allowedTickers} onChange={(v) => set('allowedTickers', v)} placeholder={ph('allowedTickers')} />
        <TickerListField label="Blocked tickers (comma-separated)" value={form.blockedTickers} onChange={(v) => set('blockedTickers', v)} placeholder={ph('blockedTickers')} />
      </FormSection>

      <FormSection title="Filters">
        <NumberField label="Min parser confidence (0-1)" value={form.minConfidence} onChange={(v) => set('minConfidence', v)} placeholder={ph('minConfidence')} min={0} max={1} step={0.05} />
        <SelectField
          label="Regular market hours only"
          value={form.regularHoursOnly === undefined ? undefined : String(form.regularHoursOnly)}
          options={['true', 'false']}
          placeholder={ph('regularHoursOnly')}
          onChange={(v) => set('regularHoursOnly', v === undefined ? undefined : v === 'true')}
        />
      </FormSection>

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={mutation.isPending}
          className="rounded-lg bg-brand px-5 py-2.5 text-sm font-medium text-ink-900 transition-colors hover:bg-brand/80 disabled:opacity-50"
        >
          {mutation.isPending ? 'Saving…' : 'Save settings'}
        </button>
        {mutation.isSuccess && (
          <span className="text-sm text-gain">Saved.</span>
        )}
        {mutation.isError && (
          <span className="text-sm text-loss">
            {(mutation.error as Error).message}
          </span>
        )}
      </div>
    </form>
  )
}

const USD = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
})

/** What the entry amount comes to for the account as it is now. */
function EntryAmountHint({
  entryPct,
  maxSingleContractPct,
  accountLabel,
}: {
  entryPct: number | null
  maxSingleContractPct: number
  accountLabel: string
}) {
  // Shares the dashboard's cache; `retry: false` so a disconnected broker
  // says so immediately instead of after three attempts.
  const portfolio = useQuery({
    queryKey: ['portfolio'],
    queryFn: fetchPortfolio,
    retry: false,
  })
  if (entryPct === null) {
    return <p className="text-xs text-warn">Buys nothing until you set an entry amount.</p>
  }
  if (portfolio.data === undefined) {
    return <p className="text-xs text-ink-400">Connect {accountLabel} to see this in dollars.</p>
  }
  const { buyingPowerUsd } = portfolio.data
  const share = (pct: number): string => USD.format((buyingPowerUsd * pct) / 100)
  return (
    <p className="text-xs text-white">
      {entryPct}% of {USD.format(buyingPowerUsd)} is {share(entryPct)} per trade.
      {maxSingleContractPct > entryPct &&
        ` If one contract costs more than that, 1 is bought, up to ${share(maxSingleContractPct)}.`}
    </p>
  )
}

type SettingsFormValues = Omit<TradeSettingsInput, 'followedCallerIds'>

/** What the form saves: not Following, and not the trading switch, which has its own save. */
function formValues({ followedCallerIds: _, tradingEnabled: __, ...rest }: TradeSettings): SettingsFormValues {
  return rest
}

/** Who to copy-trade: the roster of Callers, toggled by clicking their avatar. */
function CallersSection({
  callers,
  draft,
  disabled,
}: {
  callers: UseQueryResult<Caller[]>
  draft: FollowingDraft
  disabled: boolean
}) {
  const roster = callers.data ?? []

  return (
    <FormSection title="Callers">
      <FollowingSummary draft={draft} roster={roster} disabled={disabled} />
      {callers.isPending && (
        <p className="text-sm text-ink-400">Loading Callers…</p>
      )}
      {callers.isError && (
        <p className="text-sm text-loss">
          Failed to load Callers: {(callers.error as Error).message}
        </p>
      )}
      {callers.isSuccess && (
        <div className="flex flex-wrap gap-4">
          {roster.map((caller) => (
            <CallerTile
              key={caller.id}
              caller={caller}
              followed={draft.followed.includes(caller.id)}
              disabled={disabled}
              onToggle={() => draft.toggle(caller.id)}
            />
          ))}
        </div>
      )}
    </FormSection>
  )
}

function CallerTile({
  caller,
  followed,
  disabled,
  onToggle,
}: {
  caller: Caller
  followed: boolean
  disabled: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onToggle}
      title={followed ? `Unfollow ${caller.displayName}` : `Follow ${caller.displayName}`}
      className="flex w-16 flex-col items-center gap-1.5"
    >
      <CallerAvatar caller={caller} followed={followed} />
      <span
        className={`w-full truncate text-center text-xs ${followed ? 'text-white' : 'text-ink-400'}`}
      >
        {caller.displayName}
      </span>
    </button>
  )
}

const inputClass =
  'w-full rounded-lg border border-ink-600 bg-ink-700 px-3 py-2 text-sm text-white transition-colors focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/25'

function FormSection({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <section className="rounded-xl border border-ink-600 bg-ink-800 p-6">
      <h2 className="mb-4 text-base font-semibold text-white">{title}</h2>
      <div className="flex flex-col gap-4">{children}</div>
    </section>
  )
}

function Field({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <label className="flex flex-col gap-1.5 text-xs text-ink-400">
      {label}
      {children}
    </label>
  )
}

function SelectField<T extends string>({
  label,
  value,
  options,
  labels,
  placeholder,
  onChange,
}: {
  label: string
  value: T | undefined
  options: readonly T[]
  labels?: Partial<Record<T, string>>
  placeholder: string
  onChange: (value: T | undefined) => void
}) {
  return (
    <Field label={label}>
      <select
        className={inputClass}
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value === '' ? undefined : (e.target.value as T))}
      >
        <option value="">{placeholder}</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {labels?.[o] ?? o}
          </option>
        ))}
      </select>
    </Field>
  )
}

function NumberField({
  label,
  value,
  onChange,
  placeholder,
  min,
  max,
  step = 1,
}: {
  label: string
  value: number | undefined
  onChange: (value: number | undefined) => void
  placeholder: string
  min?: number
  max?: number
  step?: number
}) {
  return (
    <Field label={label}>
      <input
        type="number"
        className={inputClass}
        value={value ?? ''}
        placeholder={placeholder}
        min={min}
        max={max}
        step={step}
        onChange={(e) =>
          onChange(e.target.value === '' ? undefined : Number(e.target.value))
        }
      />
    </Field>
  )
}

function TickerListField({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string
  value: string[] | undefined
  onChange: (value: string[] | undefined) => void
  placeholder: string
}) {
  // Raw text state so typing commas/spaces isn't mangled by parse-on-change.
  const [text, setText] = useState(value?.join(',') ?? '')
  return (
    <Field label={label}>
      <input
        type="text"
        className={inputClass}
        value={text}
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value)
          const tickers = e.target.value
            .split(',')
            .map((t) => t.trim().toUpperCase())
            .filter((t) => t.length > 0)
          onChange(tickers.length === 0 ? undefined : tickers)
        }}
      />
    </Field>
  )
}

const DEFAULT_TRIM_LEVELS = [
  { gainPct: 25, portionPct: 25 },
  { gainPct: 50, portionPct: 25 },
  { gainPct: 75, portionPct: 25 },
  { gainPct: 100, portionPct: 25 },
]

function TrimTargets({
  levels,
  onChange,
}: {
  levels: { gainPct: number; portionPct: number }[]
  onChange: (levels: { gainPct: number; portionPct: number }[]) => void
}) {
  const ladder: LadderLevel[] = levels.map((level) => ({
    pct: level.gainPct,
    qty: level.portionPct,
    price: 0,
    label: `+${level.gainPct}%`,
    isRunner: false,
    filledAt: null,
    fillBasis: null,
  }))
  const edit = (index: number, key: 'gainPct' | 'portionPct', value: number | undefined) => {
    const next = levels.map((level, i) => (i === index ? { ...level, [key]: value ?? level[key] } : level))
    onChange(next)
  }
  return (
    <div className="flex flex-col gap-3">
      <TrimLadder ladder={ladder} pctNow={null} />
      {levels.map((level, index) => (
        <div key={index} className="grid grid-cols-2 gap-3">
          <NumberField
            label={`Target ${index + 1} gain (%)`}
            value={level.gainPct}
            onChange={(v) => edit(index, 'gainPct', v)}
            placeholder=""
            min={1}
            max={1000}
          />
          <NumberField
            label="Portion of the lot (%)"
            value={level.portionPct}
            onChange={(v) => edit(index, 'portionPct', v)}
            placeholder=""
            min={1}
            max={100}
          />
        </div>
      ))}
    </div>
  )
}
