import { Check } from 'lucide-react'

import type { Caller } from '../../lib/api'
import { discordDefaultAvatarUrl } from '../../lib/following'

interface CallerAvatarProps {
  caller: Caller
  followed: boolean
}

/** Followed = full colour, ring and check; unfollowed = grey and dimmed. */
export function CallerAvatar({ caller, followed }: CallerAvatarProps) {
  return (
    <span className="relative shrink-0">
      <img
        src={caller.avatarUrl ?? discordDefaultAvatarUrl(caller.authorId)}
        alt=""
        loading="lazy"
        className={`h-14 w-14 rounded-full ${followed ? 'ring-2 ring-brand' : 'grayscale opacity-40'}`}
      />
      {followed && (
        <span className="absolute -right-0.5 -bottom-0.5 flex size-4 items-center justify-center rounded-full bg-brand text-ink-900">
          <Check className="size-3" />
        </span>
      )}
    </span>
  )
}
