import { canSeeMonitoring } from '@mes/frontend/data/performance/monitoring'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { NoPermission } from '../../components/page-state'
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
  return (
    <h1 className='font-display text-[28px] leading-[1.15] font-semibold'>{t('nav.liveFloor')}</h1>
  )
}
