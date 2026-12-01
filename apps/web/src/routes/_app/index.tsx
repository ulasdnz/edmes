import { canSeeOverview, productionRangeSchema } from '@mes/frontend/data/performance/monitoring'
import type { PrivilegeCode } from '@mes/privileges'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { EmptyState } from '../../components/page-state'
import { OverviewPage } from '../../features/overview/overview-page'
import { startPageRedirect } from '../../navigation'

export const Route = createFileRoute('/_app/')({
  validateSearch: z.object({ range: productionRangeSchema.optional() }),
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
  const { range } = Route.useSearch()
  const navigate = Route.useNavigate()
  if (!showOverview) {
    return <EmptyState title={t('home.emptyTitle')} message={t('home.emptyMessage')} />
  }
  return (
    <OverviewPage
      range={range ?? 'currentShift'}
      onRangeChange={next => void navigate({ search: { range: next }, replace: true })}
    />
  )
}
