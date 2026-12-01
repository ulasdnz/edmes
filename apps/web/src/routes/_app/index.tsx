import { canSeeOverview } from '@mes/frontend/data/performance/monitoring'
import type { PrivilegeCode } from '@mes/privileges'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { EmptyState } from '../../components/page-state'
import { startPageRedirect } from '../../navigation'

export const Route = createFileRoute('/_app/')({
  beforeLoad: ({ context }) => {
    const can = (code: PrivilegeCode) => context.core.session.can(code)
    const target = startPageRedirect(can)
    if (target) throw redirect({ href: target, replace: true })
    return { showOverview: canSeeOverview(can) }
  },
  component: Home,
})

function Home() {
  const { t } = useTranslation()
  const { showOverview } = Route.useRouteContext()
  if (!showOverview) {
    return <EmptyState title={t('home.emptyTitle')} message={t('home.emptyMessage')} />
  }
  return (
    <h1 className='font-display text-[28px] leading-[1.15] font-semibold'>{t('nav.overview')}</h1>
  )
}
