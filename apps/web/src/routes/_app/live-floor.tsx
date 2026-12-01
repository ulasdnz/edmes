import { canSeeMonitoring } from '@mes/frontend/data/performance/monitoring'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { NoPermission } from '../../components/page-state'
import { LiveFloorPage } from '../../features/live-floor/live-floor-page'
import { stateFilterSchema } from '../../features/monitoring/state'

export const Route = createFileRoute('/_app/live-floor')({
  validateSearch: z.object({ state: stateFilterSchema.optional().catch(undefined) }),
  beforeLoad: ({ context }) => ({
    canSee: canSeeMonitoring(code => context.core.session.can(code)),
  }),
  component: LiveFloor,
})

function LiveFloor() {
  const { t } = useTranslation()
  const { canSee } = Route.useRouteContext()
  if (!canSee) {
    return (
      <NoPermission
        title={t('access.noPageTitle', { page: t('nav.liveFloor') })}
        message={t('access.noPageMonitoring')}
      />
    )
  }
  const navigate = Route.useNavigate()
  const { state } = Route.useSearch()
  return (
    <LiveFloorPage
      state={state}
      onStateChange={next => void navigate({ search: { state: next }, replace: true })}
    />
  )
}
