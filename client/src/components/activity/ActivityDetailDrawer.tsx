import { useEffect, useRef } from 'react'
import { X } from 'lucide-react'

import { isOrderUnknown } from '../../lib/decisions'
import { CalledAt } from '../CalledAt'
import { CalloutCard } from '../CalloutCard'
import { Outcome } from '../TradesTable'
import { ActivityStateBadge, ReasonBadge } from './ActivityBadges'
import { activityContract, explainActivity, type ActivityItem } from './activityModel'

interface ActivityDetailDrawerProps {
  item: ActivityItem
  onClose: () => void
}

/** "What happened" to one callout, beside the message it came from. */
export function ActivityDetailDrawer({ item, onClose }: ActivityDetailDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const isBackdropPressed = useRef(false)
  useEffect(() => dialogRef.current?.showModal(), [])

  const { callout, decision } = item
  const order = decision?.order ?? null
  const contract = activityContract(item)

  // Approve and Reject go away once used, and keyboard focus with them.
  useEffect(() => {
    if (!dialogRef.current?.contains(document.activeElement)) closeRef.current?.focus()
  }, [decision?.kind])

  return (
    <dialog
      ref={dialogRef}
      aria-label="What happened"
      onClose={onClose}
      // The panel fills the dialog, so a click landing on the dialog itself was
      // on the backdrop, unless it is the end of a text selection begun inside.
      onPointerDown={(e) => {
        isBackdropPressed.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && isBackdropPressed.current) e.currentTarget.close()
      }}
      className="m-0 ml-auto h-dvh max-h-none w-full max-w-md border-l border-ink-600 bg-ink-900 text-white backdrop:bg-black/60"
    >
      <div className="flex min-h-full flex-col gap-5 p-5">
        <header className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">What happened</h2>
            {contract !== '—' && <p className="mt-1 text-sm text-ink-400">{contract}</p>}
          </div>
          <button
            ref={closeRef}
            type="button"
            aria-label="Close"
            // Not onClose: only close() puts focus back on the row.
            onClick={() => dialogRef.current?.close()}
            className="rounded-md p-1 text-ink-400 transition-colors hover:bg-ink-700 hover:text-white"
          >
            <X className="size-4" />
          </button>
        </header>

        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <ActivityStateBadge item={item} />
            {decision?.code && <ReasonBadge code={decision.code} />}
          </div>
          <p className="text-sm wrap-break-word text-ink-400">{explainActivity(item)}</p>
          {decision?.kind === 'pending_approval' && (
            <div className="flex flex-wrap items-center gap-3 max-sm:[&_button]:min-h-11 max-sm:[&_button]:px-5">
              <CalledAt at={callout?.timestamp ?? decision.at} />
              <Outcome decision={decision} />
            </div>
          )}
        </section>

        {order && (
          <dl className="grid grid-cols-2 gap-3 rounded-xl border border-ink-600 bg-ink-800 p-4 text-sm">
            <Fact label="Order" value={order.quantity === null ? `${order.side}, no size set` : `${order.side} ${order.quantity}, ${order.orderType}`} />
            <Fact label="Limit" value={formatPrice(order.limitPrice)} />
            <Fact
              label="Filled"
              value={isOrderUnknown(decision) || decision?.kind === 'sending' || order.quantity === null ? '—' : `${order.filledQuantity ?? 0} of ${order.quantity}`}
            />
            <Fact label="Average fill" value={formatPrice(order.averageFillPrice)} />
          </dl>
        )}

        <section>
          <h3 className="mb-2 text-xs text-ink-400">The message</h3>
          {callout ? (
            <CalloutCard
              authorName={callout.authorName}
              channelName={callout.channelName}
              timestamp={callout.timestamp}
              content={callout.content}
              embeds={callout.embeds}
            />
          ) : (
            <p className="text-sm text-ink-400">
              Not among the latest messages, so it cannot be shown here.
            </p>
          )}
        </section>
      </div>
    </dialog>
  )
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-ink-400">{label}</dt>
      <dd className="mt-0.5 tabular-nums">{value}</dd>
    </div>
  )
}

const formatPrice = (price: number | null | undefined): string =>
  price == null ? '—' : `$${price.toFixed(2)}`
