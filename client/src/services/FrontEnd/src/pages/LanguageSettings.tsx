import React, { useState } from 'react'
import { Link } from '~/utils/localizedRouter'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTheme } from '~/hooks/useTheme'
import { HiArrowLeft, HiTranslate } from 'react-icons/hi'
import { LANGUAGES } from '~/constants/languages'
import { apiFetch } from '~/api/client'
import { useUserByToken } from '~/hooks/useUserData'
import { useActiveToken } from '~/store/tokenDataStore'
import { useT } from '~/i18n/I18nProvider'
import ThemedListbox from '~/components/forms/ThemedListbox'
import { getDmTranslateRoute, setDmTranslateRoute, type DmTranslateRoute } from '~/utils/translate'

interface LanguagePreferences {
  preferredLanguage: string | null
  autoTranslate: boolean
}

interface SaveLanguagePreferences {
  tokenId: number
  patch: Partial<LanguagePreferences>
}

const LanguageSettings: React.FC = () => {
  const tokenId = useActiveToken()?.tokenId
  return <LanguageSettingsForm key={tokenId} tokenId={tokenId} />
}

const LanguageSettingsForm: React.FC<{ tokenId?: number }> = ({ tokenId }) => {
  const { isDark } = useTheme()
  const t = useT()
  const { data: user } = useUserByToken(tokenId)
  const queryClient = useQueryClient()

  const saveOptions = {
    // Keep writes in selection order. Each control observes its latest save.
    scope: { id: `language-settings-${tokenId}` },
    mutationFn: ({ tokenId, patch }: SaveLanguagePreferences) => apiFetch<LanguagePreferences>(
      `/api/users/${tokenId}/language`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),
    onSuccess: async (saved: LanguagePreferences, { tokenId }: SaveLanguagePreferences) => {
      const queryKey = ['userByToken', tokenId]
      await queryClient.cancelQueries({ queryKey, exact: true })
      const updated = queryClient.setQueryData<typeof user>(queryKey, current => current && { ...current, ...saved })
      if (!updated) await queryClient.invalidateQueries({ queryKey, exact: true })
    },
  }
  const languageSave = useMutation(saveOptions)
  const autoTranslateSave = useMutation(saveOptions)
  const preferredLanguage = (languageSave.isPending ? languageSave.variables?.patch.preferredLanguage : user?.preferredLanguage) ?? ''
  const autoTranslate = (autoTranslateSave.isPending ? autoTranslateSave.variables?.patch.autoTranslate : user?.autoTranslate) ?? true
  const saveFailed = languageSave.isError || autoTranslateSave.isError

  // Per-device (localStorage), not on the User row: it says where THIS
  // device is willing to send decrypted DM text. See utils/translate.ts.
  const [dmTranslateRoute, setDmTranslateRouteState] = useState<DmTranslateRoute>(() => getDmTranslateRoute())
  const onDmTranslateRouteChange = (route: DmTranslateRoute) => {
    setDmTranslateRouteState(route)
    setDmTranslateRoute(route)
  }

  const onLanguageChange = (code: string) => {
    if (tokenId) languageSave.mutate({ tokenId, patch: { preferredLanguage: code || null } })
  }

  const onAutoTranslateChange = (checked: boolean) => {
    if (tokenId) autoTranslateSave.mutate({ tokenId, patch: { autoTranslate: checked } })
  }

  const Toggle: React.FC<{ checked: boolean; onChange: (checked: boolean) => void; label?: string }> = ({ checked, onChange, label }) => (
    <button
      onClick={() => onChange(!checked)}
      disabled={!tokenId}
      aria-label={label}
      role="switch"
      aria-checked={checked}
      className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
        checked ? 'bg-yellow-500' : isDark ? 'bg-white/20' : 'bg-gray-300'
      }`}
    >
      <span
        className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
          checked ? 'translate-x-6' : 'translate-x-1'
        }`}
      />
    </button>
  )

  return (
      <div className="max-w-2xl mx-auto px-3 sm:px-6 py-4">
        <div className="flex items-center gap-4 mb-6">
          <Link
            to="/settings"
            className={`p-2 rounded-full transition-colors cursor-pointer ${
              isDark ? 'hover:bg-white/10' : 'hover:bg-gray-100'
            }`}
            aria-label={t('common.back')}
          >
            <HiArrowLeft className="w-5 h-5" />
          </Link>
          <div>
            <h1 className={`text-2xl font-bold ${isDark ? 'text-white' : 'text-gray-900'}`}>
              {t('language_settings.title')}
            </h1>
            <p className={`text-sm ${isDark ? 'text-white/60' : 'text-gray-600'}`}>
              {t('language_settings.subtitle')}
            </p>
          </div>
        </div>

        {saveFailed && (
          <p role="alert" className={`mb-4 text-sm ${isDark ? 'text-red-400' : 'text-red-700'}`}>
            {t('language_settings.save_failed')}
          </p>
        )}

        <section className="mb-8">
          <h2 className={`text-sm font-semibold mb-2 uppercase tracking-wide ${
            isDark ? 'text-white/60' : 'text-gray-400'
          }`}>
            {t('language_settings.section.display')}
          </h2>

          <div className={`py-4 border-b ${isDark ? 'border-white/10' : 'border-gray-100'}`}>
            <div className="flex items-start gap-3">
              <div className={`mt-0.5 ${isDark ? 'text-white/60' : 'text-gray-500'}`}>
                <HiTranslate className="w-5 h-5" />
              </div>
              <div className="flex-1">
                <h3 className={`font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>
                  {t('language_settings.your_language.title')}
                </h3>
                <p className={`text-sm mb-3 ${isDark ? 'text-white/50' : 'text-gray-500'}`}>
                  {t('language_settings.your_language.description')}
                </p>
                <ThemedListbox
                  isDark={isDark}
                  disabled={!tokenId}
                  value={preferredLanguage}
                  onChange={onLanguageChange}
                  className="max-w-xs"
                  options={[
                    { value: '', label: t('language_settings.browser_default') },
                    ...LANGUAGES.map(l => ({
                      value: l.code,
                      label: l.name + (l.name !== l.native ? ` (${l.native})` : ''),
                    })),
                  ]}
                />
              </div>
            </div>
          </div>
        </section>

        <section className="mb-8">
          <h2 className={`text-sm font-semibold mb-2 uppercase tracking-wide ${
            isDark ? 'text-white/60' : 'text-gray-400'
          }`}>
            {t('language_settings.section.translation')}
          </h2>

          <div className={`flex items-center justify-between py-4 border-b ${
            isDark ? 'border-white/10' : 'border-gray-100'
          }`}>
            <div className="flex items-start gap-3 flex-1">
              <div className={`mt-0.5 ${isDark ? 'text-white/60' : 'text-gray-500'}`}>
                <HiTranslate className="w-5 h-5" />
              </div>
              <div className="flex-1">
                <h3 className={`font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>
                  {t('language_settings.auto_translate.title')}
                </h3>
                <p className={`text-sm ${isDark ? 'text-white/50' : 'text-gray-500'}`}>
                  {t('language_settings.auto_translate.description')}
                </p>
              </div>
            </div>
            <Toggle checked={autoTranslate} onChange={onAutoTranslateChange} label={t('language_settings.auto_translate.title')} />
          </div>

          {/* Where decrypted DM text goes when the user translates a DM.
              Public posts always use the node proxy (the text is public);
              DMs default to the browser → Google path so the node operator
              never sees them. Stored per device, see utils/translate.ts. */}
          <div className={`py-4 border-b ${isDark ? 'border-white/10' : 'border-gray-100'}`}>
            <div className="flex items-start gap-3">
              <div className={`mt-0.5 ${isDark ? 'text-white/60' : 'text-gray-500'}`}>
                <HiTranslate className="w-5 h-5" />
              </div>
              <div className="flex-1">
                <h3 className={`font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>
                  {t('language_settings.dm_route.title')}
                </h3>
                <p className={`text-sm ${isDark ? 'text-white/50' : 'text-gray-500'}`}>
                  {t('language_settings.dm_route.description')}
                </p>
                <div role="radiogroup" aria-label={t('language_settings.dm_route.title')} className="mt-3 flex flex-col gap-2">
                  {([
                    { value: 'browser', title: t('language_settings.dm_route.browser.title'), desc: t('language_settings.dm_route.browser.description') },
                    { value: 'node',    title: t('language_settings.dm_route.node.title'),    desc: t('language_settings.dm_route.node.description') },
                  ] as const).map(opt => {
                    const selected = dmTranslateRoute === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => onDmTranslateRouteChange(opt.value)}
                        className={`text-left px-3 py-2 rounded-lg border transition-colors cursor-pointer ${
                          selected
                            ? 'border-yellow-500 bg-yellow-500/10'
                            : isDark ? 'border-white/10 hover:bg-white/5' : 'border-gray-200 hover:bg-gray-50'
                        }`}
                      >
                        <div className={`text-sm font-medium ${isDark ? 'text-white' : 'text-gray-900'}`}>{opt.title}</div>
                        <div className={`text-xs ${isDark ? 'text-white/50' : 'text-gray-500'}`}>{opt.desc}</div>
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>
        </section>

        <div className={`mt-6 px-4 py-3 rounded-lg text-xs ${
          isDark ? 'bg-white/5 text-white/50' : 'bg-gray-50 text-gray-500'
        }`}>
          {t('language_settings.privacy_notice')}
        </div>
      </div>
  )
}

export default LanguageSettings
