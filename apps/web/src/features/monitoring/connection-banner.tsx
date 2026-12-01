import { useAppCore, useConnection, useSession } from '@mes/frontend/core'
import { formatInstant } from '@mes/frontend/time'
import { Banner } from '@mes/ui/components/banner'
import { Button } from '@mes/ui/components/button'
import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

export function ConnectionBanner(): ReactNode {
  const connection = useConnection()
  if (connection.status === 'live') return null
  return <LostNotice since={connection.since} />
}

// Mounted only while the connection is not live. A reconnecting connection has no start moment of
// its own, so the notice dates itself by the moment it appeared.
function LostNotice(props: { since: Date | null }): ReactNode {
  const { t, i18n } = useTranslation()
  const { realtime } = useAppCore()
  const { plantTimezone, serverClock } = useSession()
  const [appeared] = useState(() => serverClock?.now() ?? new Date())
  // The outage began at the earliest moment known while not live; a later status never moves it
  const earliest = useRef<Date | null>(null)
  const candidate = props.since ?? appeared
  if (!earliest.current || candidate < earliest.current) earliest.current = candidate
  const time = formatInstant(earliest.current.toISOString(), {
    timeZone: plantTimezone ?? 'UTC',
    locale: i18n.language,
    style: 'time',
  })
  return (
    <Banner tone='warn' role='status'>
      <span>{t('monitoring.connection.lost', { time })}</span>
      <Button type='button' size='sm' onClick={() => realtime.retryNow()}>
        {t('monitoring.connection.retry')}
      </Button>
    </Banner>
  )
}
