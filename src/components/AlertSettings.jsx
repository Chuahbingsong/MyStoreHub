import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { supabase } from '@/lib/supabase'
import { sendTestSummary } from '@/lib/push'
import { useTranslation } from '@/lib/i18n/I18nContext'

// Must match DEFAULT_ALERT_SETTINGS in api/_lib/alertSettings.js and the
// column defaults in supabase/store_alerts_migration.sql.
export const DEFAULT_ALERT_SETTINGS = {
  new_orders: true,
  low_stock: true,
  low_stock_threshold: 5,
  morning_summary: true,
  morning_summary_hour: 8,
  returns: true,
  bad_reviews: true,
  bad_review_max_stars: 3,
}

const SETTING_KEYS = Object.keys(DEFAULT_ALERT_SETTINGS)

const triggerClass =
  'h-8 w-[120px] shrink-0 rounded-lg border-[#E5E7EB] !bg-white text-xs text-[#1F2937]'
const contentClass = 'border border-[#E5E7EB] bg-white text-[#1F2937]'

function Row({ label, description, children }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-[#F3F4F6] py-3 first:border-t-0 first:pt-0">
      <div className="min-w-0">
        <p className="text-sm font-medium text-[#1F2937]">{label}</p>
        {description ? <p className="mt-0.5 text-xs text-[#6B7280]">{description}</p> : null}
      </div>
      {children}
    </div>
  )
}

function NumberSelect({ value, options, onChange, disabled, ariaLabel }) {
  const items = options.map((o) => ({ value: String(o.value), label: o.label }))
  return (
    <Select
      items={items}
      value={String(value)}
      onValueChange={(v) => onChange(Number(v))}
      disabled={disabled}
    >
      <SelectTrigger className={triggerClass} aria-label={ariaLabel}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className={contentClass}>
        {items.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

// One on/off switch per alert type, saved to notification_settings.
// These apply to every device signed in to this account; the device switch
// above decides whether THIS device receives pushes at all.
export default function AlertSettings({ userId }) {
  const { t } = useTranslation()
  const [settings, setSettings] = useState(DEFAULT_ALERT_SETTINGS)
  const [loading, setLoading] = useState(true)
  const [unavailable, setUnavailable] = useState(false)
  const [saving, setSaving] = useState(null)
  const [testing, setTesting] = useState(false)

  useEffect(() => {
    if (!userId) return
    let cancelled = false
    ;(async () => {
      const { data, error } = await supabase
        .from('notification_settings')
        .select(SETTING_KEYS.join(','))
        .eq('user_id', userId)
        .maybeSingle()
      if (cancelled) return
      if (error) {
        // Table not created yet (migration not run) — show defaults, read-only.
        setUnavailable(true)
      } else if (data) {
        setSettings({ ...DEFAULT_ALERT_SETTINGS, ...data })
      }
      setLoading(false)
    })()
    return () => {
      cancelled = true
    }
  }, [userId])

  async function save(key, value) {
    const previous = settings
    const next = { ...settings, [key]: value }
    setSettings(next)
    setSaving(key)
    const { error } = await supabase
      .from('notification_settings')
      .upsert(
        { user_id: userId, ...next, updated_at: new Date().toISOString() },
        { onConflict: 'user_id' },
      )
    setSaving(null)
    if (error) {
      setSettings(previous)
      toast.error(t('settings.alerts.saveError'))
    }
  }

  async function handleTestSummary() {
    setTesting(true)
    try {
      const result = await sendTestSummary()
      if (result.ok && result.delivered > 0) toast.success(t('settings.alerts.testSummarySent'))
      else if (result.ok) toast.error(t('settings.alerts.testSummaryNoDevice'))
      else toast.error(t('settings.alerts.testSummaryError'))
    } catch {
      toast.error(t('settings.alerts.testSummaryError'))
    } finally {
      setTesting(false)
    }
  }

  const disabled = loading || unavailable
  const sw = (key, ariaKey) => (
    <Switch
      checked={!!settings[key]}
      disabled={disabled || saving === key}
      onCheckedChange={(v) => save(key, v)}
      aria-label={t(ariaKey)}
    />
  )

  const thresholdOptions = [1, 2, 3, 5, 10, 20, 50].map((n) => ({ value: n, label: `≤ ${n}` }))
  if (!thresholdOptions.some((o) => o.value === settings.low_stock_threshold)) {
    thresholdOptions.push({
      value: settings.low_stock_threshold,
      label: `≤ ${settings.low_stock_threshold}`,
    })
    thresholdOptions.sort((a, b) => a.value - b.value)
  }
  const hourOptions = Array.from({ length: 17 }, (_, i) => i + 5).map((h) => ({
    value: h,
    label: `${String(h).padStart(2, '0')}:00`,
  }))
  if (!hourOptions.some((o) => o.value === settings.morning_summary_hour)) {
    hourOptions.push({
      value: settings.morning_summary_hour,
      label: `${String(settings.morning_summary_hour).padStart(2, '0')}:00`,
    })
    hourOptions.sort((a, b) => a.value - b.value)
  }
  const starOptions = [1, 2, 3, 4].map((n) => ({
    value: n,
    label: t('settings.alerts.starsOrLess', { n }),
  }))

  return (
    <div className="mt-3 rounded-xl bg-white border border-[#ECECEC] shadow-sm p-4">
      <p className="text-sm font-semibold text-[#1F2937]">{t('settings.alerts.title')}</p>
      <p className="mb-3 mt-0.5 text-xs text-[#6B7280]">{t('settings.alerts.description')}</p>
      {unavailable ? (
        <p className="mb-3 rounded-lg bg-[#F9FAFB] px-3 py-2 text-xs text-[#6B7280]">
          {t('settings.alerts.unavailable')}
        </p>
      ) : null}

      <Row label={t('settings.alerts.newOrders')} description={t('settings.alerts.newOrdersHint')}>
        {sw('new_orders', 'settings.alerts.newOrders')}
      </Row>

      <Row label={t('settings.alerts.lowStock')} description={t('settings.alerts.lowStockHint')}>
        {sw('low_stock', 'settings.alerts.lowStock')}
      </Row>
      {settings.low_stock ? (
        <Row label={t('settings.alerts.lowStockThreshold')}>
          <NumberSelect
            value={settings.low_stock_threshold}
            options={thresholdOptions}
            onChange={(v) => save('low_stock_threshold', v)}
            disabled={disabled || saving === 'low_stock_threshold'}
            ariaLabel={t('settings.alerts.lowStockThreshold')}
          />
        </Row>
      ) : null}

      <Row
        label={t('settings.alerts.morningSummary')}
        description={t('settings.alerts.morningSummaryHint')}
      >
        {sw('morning_summary', 'settings.alerts.morningSummary')}
      </Row>
      {settings.morning_summary ? (
        <Row label={t('settings.alerts.morningSummaryHour')}>
          <NumberSelect
            value={settings.morning_summary_hour}
            options={hourOptions}
            onChange={(v) => save('morning_summary_hour', v)}
            disabled={disabled || saving === 'morning_summary_hour'}
            ariaLabel={t('settings.alerts.morningSummaryHour')}
          />
        </Row>
      ) : null}

      <Row label={t('settings.alerts.returns')} description={t('settings.alerts.returnsHint')}>
        {sw('returns', 'settings.alerts.returns')}
      </Row>

      <Row label={t('settings.alerts.badReviews')} description={t('settings.alerts.badReviewsHint')}>
        {sw('bad_reviews', 'settings.alerts.badReviews')}
      </Row>
      {settings.bad_reviews ? (
        <Row label={t('settings.alerts.badReviewStars')}>
          <NumberSelect
            value={settings.bad_review_max_stars}
            options={starOptions}
            onChange={(v) => save('bad_review_max_stars', v)}
            disabled={disabled || saving === 'bad_review_max_stars'}
            ariaLabel={t('settings.alerts.badReviewStars')}
          />
        </Row>
      ) : null}

      <div className="mt-2 border-t border-[#F3F4F6] pt-3">
        <Button variant="outline" size="sm" disabled={testing || unavailable} onClick={handleTestSummary}>
          {testing && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {t('settings.alerts.testSummary')}
        </Button>
      </div>
    </div>
  )
}
