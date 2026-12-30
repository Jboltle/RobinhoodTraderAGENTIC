import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ExternalLink, X } from 'lucide-react'

import { ACCOUNTS_QUERY_KEY, listAccounts, useAccounts } from '../lib/accounts'
import {
  connectAlpacaPaperKeys,
  connectBroker,
  fetchAlpacaPaper,
  fetchBrokerStatus,
  submitBrokerRedirect,
} from '../lib/api'
import type { BrokerStatus } from '../lib/api'

const STATUS_POLL_MS = 5000
const CLIPBOARD_POLL_MS = 1000
const SUCCESS_CLOSE_MS = 1500
/** A pasted callback URL always has this; anything else in the clipboard isn't one. */
const CALLBACK_URL_RE = /^https?:\/\/\S*[?&]code=[^&\s]+/

const ROBINHOOD_TITLE = 'Connect Robinhood'
const CHOICE_TITLE = 'Connect an account'
const ALPACA_TITLE = 'Add Alpaca paper'
const NO_ACCOUNT_LIST_NOTICE = 'Your accounts could not be read, so nothing was started. Try again.'

/**
 * What the open dialog shows. `loading` waits for the account list, which
 * says whether there is a choice to offer.
 */
type Step = 'loading' | 'choose' | 'robinhood' | 'alpaca'

/**
 * The connect/reconnect dialog, shared by the dashboard's ConnectBanner, the
 * settings page's connection section and the account menu.
 */
export function ConnectDialog({
  open,
  force,
  onClose,
}: {
  open: boolean
  force: boolean
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const accounts = useAccounts({ refetchInterval: open ? STATUS_POLL_MS : false })

  const [chosen, setChosen] = useState<Step | null>(null)

  const sharedDeploymentAlpaca = accounts.data?.canConnectAlpacaPaper === true
  const firstStep: Step = accounts.isPending ? 'loading' : force ? 'robinhood' : 'choose'
  const step = open ? (chosen ?? firstStep) : null
  const robinhoodOpen = step === 'robinhood'
  const alpacaOpen = step === 'alpaca'

  const status = useQuery<BrokerStatus>({
    queryKey: ['broker-status'],
    queryFn: fetchBrokerStatus,
    refetchInterval: robinhoodOpen ? STATUS_POLL_MS : false,
    retry: false,
    enabled: open || accounts.data !== undefined,
  })

  const [redirectUrl, setRedirectUrl] = useState('')
  const [authUrl, setAuthUrl] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const submit = useMutation({
    mutationFn: submitBrokerRedirect,
    onSuccess: () => {
      setRedirectUrl('')
      void queryClient.invalidateQueries({ queryKey: ['broker-status'] })
    },
  })

  const connect = useMutation({
    mutationFn: connectBroker,
    onSuccess: (result) => {
      setAuthUrl(result.authUrl)
      void queryClient.invalidateQueries({ queryKey: ['broker-status'] })
    },
  })

  const startConnect = useRef(connect.mutate)
  startConnect.current = connect.mutate
  useEffect(() => {
    if (robinhoodOpen) startConnect.current({ force })
  }, [robinhoodOpen, force])

  const viewedAccountId = accounts.data?.selectedAccountId

  const addAlpaca = useMutation({
    mutationFn: (accountId: string) => fetchAlpacaPaper(accountId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY })
      onCloseRef.current()
    },
  })

  const [alpacaApiKey, setAlpacaApiKey] = useState('')
  const [alpacaApiSecret, setAlpacaApiSecret] = useState('')

  const connectAlpacaKeys = useMutation({
    mutationFn: ({ accountId, apiKey, apiSecret }: { accountId: string; apiKey: string; apiSecret: string }) =>
      connectAlpacaPaperKeys(accountId, { apiKey, apiSecret }),
    onSuccess: () => {
      setAlpacaApiKey('')
      setAlpacaApiSecret('')
      void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY })
      onCloseRef.current()
    },
  })

  useEffect(() => {
    if (!alpacaOpen || viewedAccountId === undefined || !sharedDeploymentAlpaca) return
    addAlpaca.mutate(viewedAccountId)
  }, [alpacaOpen, viewedAccountId, sharedDeploymentAlpaca])

  useEffect(() => {
    if (open) return
    setChosen(null)
    setAlpacaApiKey('')
    setAlpacaApiSecret('')
  }, [open])

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (open && !el.open) el.showModal()
    if (!open && el.open) el.close()
  }, [open])

  const firstChoiceRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (step === 'choose' && open) firstChoiceRef.current?.focus()
  }, [step, open])

  const robinhood = listAccounts(accounts.data).find((account) => account.adapter === 'robinhood')
  const viewingRobinhood =
    robinhood === undefined || robinhood.id === accounts.data?.selectedAccountId

  const data = status.data
  const pendingUrl = authUrl ?? data?.authUrl ?? null
  const connected = viewingRobinhood ? data?.connected === true : robinhood?.connected
  const awaitingPaste = robinhoodOpen && !connected && pendingUrl !== null && !submit.isSuccess

  useEffect(() => {
    if (!connected || !robinhoodOpen) return
    void queryClient.invalidateQueries({ queryKey: ACCOUNTS_QUERY_KEY })
    const timer = setTimeout(() => onCloseRef.current(), SUCCESS_CLOSE_MS)
    return () => clearTimeout(timer)
  }, [connected, robinhoodOpen, queryClient])

  const clipboard = useClipboardCallback(awaitingPaste, (url) => {
    if (!submit.isPending) submit.mutate(url)
  })

  const canGoBack = robinhoodOpen && firstStep === 'choose'
  const backFromRobinhood = (): void => {
    submit.reset()
    setAuthUrl(null)
    setRedirectUrl('')
    setChosen('choose')
  }

  const title =
    step === 'alpaca' ? ALPACA_TITLE : step === 'choose' || step === 'loading' ? CHOICE_TITLE : ROBINHOOD_TITLE
  const showsRobinhood = step === null || robinhoodOpen

  return (
    <dialog
      ref={dialogRef}
      aria-label={title}
      onClose={onClose}
      className="m-auto w-[calc(100%-2rem)] max-w-xl rounded-xl border border-warn/40 bg-ink-800 p-5 text-white backdrop:bg-black/60"
    >
      <div className="flex items-start justify-between gap-3">
        <h2 className="text-sm font-medium text-white">
          {showsRobinhood && connected ? 'Connected' : title}
        </h2>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="rounded-md p-1 text-ink-400 transition-colors hover:bg-ink-700 hover:text-white"
        >
          <X className="size-4" />
        </button>
      </div>

      {step === 'loading' && (
        <p role="status" className="mt-3 text-xs text-ink-400">
          Loading your accounts…
        </p>
      )}

      {step === 'choose' && (
        <div role="group" aria-label="What to connect" className="mt-4 grid gap-3 sm:grid-cols-2">
          <button
            ref={firstChoiceRef}
            type="button"
            onClick={() => setChosen('robinhood')}
            className={choiceClass}
          >
            <span className="text-sm font-medium text-white">
              {robinhood?.connected ? 'Reconnect Robinhood' : 'Robinhood'}
            </span>
            <span className="text-xs text-ink-400">Sign in to your Robinhood account.</span>
          </button>
          <button
            type="button"
            onClick={() => {
              if (viewedAccountId === undefined) return
              setChosen('alpaca')
            }}
            disabled={viewedAccountId === undefined}
            className={choiceClass}
          >
            <span className="text-sm font-medium text-white">Alpaca paper</span>
            <span className="text-xs text-ink-400">
              {sharedDeploymentAlpaca
                ? `Add the deployment's Alpaca paper account. ${NEW_ACCOUNT_NOTE}`
                : 'Connect your Alpaca paper API keys.'}
            </span>
          </button>
        </div>
      )}

      {alpacaOpen && (
        <div className="mt-4 flex flex-col gap-3">
          {viewedAccountId === undefined && (
            <p role="alert" className="text-xs text-loss">
              {NO_ACCOUNT_LIST_NOTICE}
            </p>
          )}
          {sharedDeploymentAlpaca ? (
            <>
              {addAlpaca.isPending && (
                <p role="status" className="text-xs text-ink-400">
                  Adding Alpaca paper…
                </p>
              )}
              {addAlpaca.isError && (
                <p role="alert" className="text-xs text-loss">
                  {(addAlpaca.error as Error).message}
                </p>
              )}
              {addAlpaca.isSuccess && (
                <p role="status" className="text-sm text-ink-400">
                  Alpaca paper is in the account menu. {NEW_ACCOUNT_NOTE}
                </p>
              )}
            </>
          ) : (
            <>
              <p className="text-xs text-ink-400">
                Use paper keys from the{' '}
                <a
                  href="https://app.alpaca.markets/paper/dashboard/overview"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-brand underline"
                >
                  Alpaca paper dashboard
                </a>
                . Keys are encrypted and stored on your account only.
              </p>
              <form
                className="flex flex-col gap-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (viewedAccountId === undefined) return
                  const apiKey = alpacaApiKey.trim()
                  const apiSecret = alpacaApiSecret.trim()
                  if (!apiKey || !apiSecret) return
                  connectAlpacaKeys.mutate({ accountId: viewedAccountId, apiKey, apiSecret })
                }}
              >
                <label className="flex flex-col gap-1 text-xs text-ink-400">
                  API Key ID
                  <input
                    type="password"
                    autoComplete="off"
                    value={alpacaApiKey}
                    onChange={(e) => setAlpacaApiKey(e.target.value)}
                    className="rounded-lg border border-ink-600 bg-ink-900 px-3 py-2 text-sm text-white placeholder:text-ink-500 focus:border-brand focus:outline-none"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-ink-400">
                  Secret key
                  <input
                    type="password"
                    autoComplete="off"
                    value={alpacaApiSecret}
                    onChange={(e) => setAlpacaApiSecret(e.target.value)}
                    className="rounded-lg border border-ink-600 bg-ink-900 px-3 py-2 text-sm text-white placeholder:text-ink-500 focus:border-brand focus:outline-none"
                  />
                </label>
                <button
                  type="submit"
                  disabled={
                    connectAlpacaKeys.isPending ||
                    viewedAccountId === undefined ||
                    !alpacaApiKey.trim() ||
                    !alpacaApiSecret.trim()
                  }
                  className="w-fit rounded-lg bg-brand px-4 py-2 text-sm font-medium text-ink-900 transition-opacity disabled:opacity-50"
                >
                  {connectAlpacaKeys.isPending ? 'Connecting…' : 'Connect Alpaca paper'}
                </button>
              </form>
              {connectAlpacaKeys.isError && (
                <p role="alert" className="text-xs text-loss">
                  {(connectAlpacaKeys.error as Error).message}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {showsRobinhood &&
        (connected ? (
          <p className="mt-3 text-sm text-ink-400">Robinhood is connected.</p>
        ) : (
          <div className="mt-4 flex flex-col gap-4">
            {!connect.isError && <BeforeYouStart />}

            {connect.isPending && !pendingUrl && <p className="text-xs text-ink-400">Starting…</p>}

            {connect.isError && <p className="text-xs text-loss">{(connect.error as Error).message}</p>}

            {pendingUrl && (
              <div className="flex flex-col gap-3">
                <a
                  href={pendingUrl}
                  target="_blank"
                  rel="noopener"
                  onClick={(e) => {
                    e.preventDefault()
                    window.open(pendingUrl, '_blank', 'noopener')
                  }}
                  className="inline-flex w-fit items-center gap-1.5 rounded-md bg-warn/20 px-3 py-1.5 text-xs font-medium text-warn transition-colors hover:bg-warn/30"
                >
                  Authorize in Robinhood
                  <ExternalLink className="size-3.5" />
                </a>

                <p className="text-xs text-ink-400">
                  {clipboard.watching
                    ? 'Waiting for you to approve — copy the address from the error page and it will be picked up automatically.'
                    : 'After approving, copy the 127.0.0.1 address from your browser and paste it below.'}
                </p>

                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (redirectUrl.trim()) submit.mutate(redirectUrl.trim())
                  }}
                >
                  <input
                    type="text"
                    value={redirectUrl}
                    onChange={(e) => setRedirectUrl(e.target.value)}
                    placeholder="http://127.0.0.1:8788/oauth/callback?code=…"
                    className="w-full max-w-xl rounded-lg border border-ink-600 bg-ink-900 px-3 py-2 text-sm text-white placeholder:text-ink-400 focus:border-brand focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={submit.isPending || !redirectUrl.trim()}
                    className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-ink-900 transition-opacity disabled:opacity-50"
                  >
                    {submit.isPending ? 'Connecting…' : 'Finish connecting'}
                  </button>
                </form>

                {submit.isPending && (
                  <span className="text-xs text-ink-400">Exchanging the code for tokens…</span>
                )}
                {submit.isSuccess && (
                  <span className="text-xs text-ink-400">
                    Code submitted — waiting for the connection to come up…
                  </span>
                )}
                {submit.isError && (
                  <span className="text-xs text-loss">{(submit.error as Error).message}</span>
                )}
              </div>
            )}

            {canGoBack && (
              <button
                type="button"
                onClick={backFromRobinhood}
                className="w-fit rounded-lg border border-ink-600 px-4 py-2 text-sm text-ink-400 transition-colors hover:text-white"
              >
                Back
              </button>
            )}
          </div>
        ))}
    </dialog>
  )
}

const NEW_ACCOUNT_NOTE =
  'A new account copies nothing from your other accounts. It asks before each trade and buys nothing until you set an entry amount, turn trading on and follow someone.'

const choiceClass =
  'flex flex-col gap-1 rounded-lg border border-ink-600 bg-ink-900 px-4 py-3 text-left transition-colors hover:border-brand focus-visible:border-brand focus-visible:outline-none'

function BeforeYouStart() {
  return (
    <ul className="flex flex-col gap-2 text-xs text-ink-400">
      <li className="flex gap-2">
        <AlertTriangle className="mt-px size-3.5 shrink-0 text-warn" />
        <span>
          After you approve, your browser will show{' '}
          <span className="text-white">“can’t reach this page”</span>. That is expected — Robinhood
          redirects to <code>127.0.0.1</code> on your own machine, where nothing is listening. The
          address bar still holds what we need.
        </span>
      </li>
      <li className="flex gap-2">
        <AlertTriangle className="mt-px size-3.5 shrink-0 text-warn" />
        <span>
          Connecting uses up this Robinhood account’s{' '}
          <span className="text-white">Claude Code</span> agent slot — the app authorizes under that
          name. If you use Claude Code with this Robinhood account, connecting here will collide with
          it.
        </span>
      </li>
    </ul>
  )
}

function useClipboardCallback(
  enabled: boolean,
  onFound: (url: string) => void,
): { watching: boolean } {
  const [watching, setWatching] = useState(false)
  const onFoundRef = useRef(onFound)
  onFoundRef.current = onFound

  useEffect(() => {
    if (!enabled || !window.isSecureContext || !navigator.clipboard?.readText) {
      setWatching(false)
      return
    }

    let stopped = false
    let lastSeen = ''
    setWatching(true)

    const poll = async (): Promise<void> => {
      if (stopped || document.visibilityState !== 'visible') return
      try {
        const text = (await navigator.clipboard.readText()).trim()
        if (text === lastSeen) return
        lastSeen = text
        if (CALLBACK_URL_RE.test(text)) {
          stopped = true
          setWatching(false)
          onFoundRef.current(text)
        }
      } catch {
        stopped = true
        setWatching(false)
      }
    }

    const timer = setInterval(() => void poll(), CLIPBOARD_POLL_MS)
    return () => {
      stopped = true
      clearInterval(timer)
      setWatching(false)
    }
  }, [enabled])

  return { watching }
}