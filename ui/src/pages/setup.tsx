import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { mutationErrorText } from '@/lib/mutation-error';
import {
  Eye,
  EyeOff,
  Check,
  ArrowRight,
  ArrowLeft,
  Loader2,
  ExternalLink,
  AlertCircle,
  CheckCircle2,
} from 'lucide-react';
import type { ZodTypeAny } from 'zod/v3';
import {
  setupSchema,
  ADMIN_PASSWORD_MIN,
  platformAddresses,
  isIpAddress,
  DEFAULT_LOGIN_USERNAME,
  BRAND_NAME,
} from '@fd/shared';
import { Button, Card, Input, Label } from '@fd/uikit';
import { BrandMark } from '@/components/brand-mark';
import { ru, t } from '@/i18n';
import { cn } from '@/lib/utils';
import { setup, type SetupResult } from '@/api/auth';
import { checkSetupStatus, verifyDns } from '@/api/settings';

const STEPS = [
  { label: t('authSetupStepPassword'), number: 1 },
  { label: t('authSetupStepDomain'), number: 2 },
  { label: t('authSetupStepDone'), number: 3 },
] as const;

/**
 * Проверка поля ТЕМИ ЖЕ правилами, что и на сервере (QA F-05, F-06).
 *
 * Раньше мастер держал свои условия текстом («минимум 8 символов»), сервер
 * требовал 14, и человек узнавал об этом через два экрана — пароль к тому
 * моменту уже введён и забыт. Схема одна на обе стороны, поэтому разъехаться
 * им больше негде.
 */
function fieldError(schema: ZodTypeAny, value: string): string | null {
  const result = schema.safeParse(value);
  if (result.success) return null;
  return result.error.issues[0]?.message ?? t('authSetupFieldInvalid');
}

/* ---------- Step Indicator ---------- */

function StepIndicator({ current }: { current: number }) {
  return (
    <div className="flex items-center justify-center gap-0">
      {STEPS.map((step, i) => (
        <div key={step.number} className="flex items-center">
          {/* circle */}
          <div className="flex flex-col items-center gap-2">
            <div
              className={cn(
                'flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold transition-all duration-300',
                // `text-background`, а не `text-white`: в тёмной теме
                // `--status-success` это emerald-500, и белая галочка на нём
                // даёт ~2.3:1. Токен фона отдаёт белый в светлой теме (там всё
                // как было) и чёрный в тёмной — читается в обеих.
                i + 1 < current && 'bg-status-success text-background',
                i + 1 === current && 'bg-primary text-primary-foreground ring-4 ring-primary/25',
                i + 1 > current && 'bg-secondary text-muted-foreground',
              )}
            >
              {i + 1 < current ? <Check className="h-5 w-5" /> : step.number}
            </div>
            <span
              className={cn(
                'text-xs font-medium transition-colors duration-300',
                i + 1 === current ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              {step.label}
            </span>
          </div>

          {/* connector line */}
          {i < STEPS.length - 1 && (
            <div
              className={cn(
                // Соединитель сжимается первым: на узком экране полоса из
                // трёх шагов иначе выталкивает карточку за вьюпорт.
                'mx-2 mb-6 h-0.5 w-6 shrink rounded-full transition-colors duration-300 sm:w-10 md:w-16',
                i + 1 < current ? 'bg-status-success' : 'bg-secondary',
              )}
            />
          )}
        </div>
      ))}
    </div>
  );
}

/* ---------- Password Input with toggle ---------- */

function PasswordField({
  id,
  label,
  value,
  onChange,
  onBlur,
  placeholder,
  error,
  autoComplete,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  onBlur?: () => void;
  placeholder?: string;
  error?: string;
  autoComplete: string;
}) {
  const [show, setShow] = useState(false);

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="relative">
        <Input
          id={id}
          name={id}
          type={show ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          placeholder={placeholder}
          autoComplete={autoComplete}
          // Проверка поля объявлена машинно, а не только цветом текста ниже:
          // «красная строка под полем» для скринридера не существует, пока она
          // не связана с самим полем.
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-error` : undefined}
          className="pr-10"
        />
        <button
          type="button"
          tabIndex={-1}
          onClick={() => setShow((p) => !p)}
          aria-label={show ? t('authPasswordHide') : t('authPasswordShow')}
          className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
        >
          {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
      {/* `text-status-error`, а не `text-destructive`: это СОСТОЯНИЕ поля
          («не совпадают»), а не разрушающее действие. Плюс в тёмной теме
          `--destructive` — это тёмно-бордовая ЗАЛИВКА (#7f1d1d), и как цвет
          текста она давала 1.97:1 к фону, то есть строку было не прочитать
          именно в теме, которая у панели стоит по умолчанию. */}
      {error && (
        <p id={`${id}-error`} className="text-sm text-status-error">
          {error}
        </p>
      )}
    </div>
  );
}

/* ---------- Step 1: Password ---------- */

function StepPassword({
  password,
  setPassword,
  confirmPassword,
  setConfirmPassword,
  onNext,
}: {
  password: string;
  setPassword: (v: string) => void;
  confirmPassword: string;
  setConfirmPassword: (v: string) => void;
  onNext: () => void;
}) {
  const [touched, setTouched] = useState({ password: false, confirm: false });

  const passwordProblem = fieldError(setupSchema.shape.password, password);
  const mismatch = password !== confirmPassword;
  const valid = !passwordProblem && !mismatch && confirmPassword.length > 0;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    // Показываем всё, что не так, а не молча ничего не делаем: неактивная
    // кнопка без объяснения — это и есть «мастер не пускает и не говорит».
    setTouched({ password: true, confirm: true });
    if (valid) onNext();
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t('authSetupPasswordTitle')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('authSetupPasswordSubtitle')}</p>
      </div>

      {/*
        Скрытое поле имени пользователя (QA F-09, F-19). Без него Chrome не
        считает форму формой входа: он не предлагал сохранить пароль вообще, а
        когда предлагал — раньше сохранял токен GitHub с соседнего шага
        мастера (история: до спеки 2026-09-06 в мастере был отдельный шаг
        ввода GitHub PAT между паролем и доменом — GitHub из мастера убран
        целиком, и такого соседнего шага больше нет). Без сохранённого
        пароля не работает и вход по отпечатку — автозаполнению нечего
        подставлять. Не `display:none`: спрятанное так поле менеджеры
        нередко пропускают, поэтому оно остаётся в потоке и убирается визуально.
      */}
      <input
        type="text"
        name="username"
        autoComplete="username"
        // PLT-F4: имя берётся из общей константы, а не из литерала. Пока здесь
        // стояло "admin", менеджер паролей сохранял пару для несуществующего
        // аккаунта — вход идёт под `owner`, и автозаполнение на форме логина
        // не срабатывало (живой прогон 2026-08-30).
        value={DEFAULT_LOGIN_USERNAME}
        readOnly
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
      />

      <PasswordField
        id="password"
        label={t('authSetupPasswordLabel')}
        value={password}
        onChange={setPassword}
        onBlur={() => setTouched((prev) => ({ ...prev, password: true }))}
        placeholder={ru.authSetupPasswordPlaceholder(ADMIN_PASSWORD_MIN)}
        autoComplete="new-password"
        error={touched.password && passwordProblem ? passwordProblem : undefined}
      />

      <PasswordField
        id="confirmPassword"
        label={t('authSetupPasswordConfirmLabel')}
        value={confirmPassword}
        onChange={setConfirmPassword}
        onBlur={() => setTouched((prev) => ({ ...prev, confirm: true }))}
        placeholder={t('authSetupPasswordConfirmPlaceholder')}
        autoComplete="new-password"
        error={touched.confirm && mismatch ? t('authSetupPasswordMismatch') : undefined}
      />

      <p className="text-xs text-muted-foreground">{t('authSetupPasswordRootNote')}</p>

      <div className="flex justify-end pt-2">
        <Button type="submit" disabled={!valid}>
          {t('authSetupNext')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </form>
  );
}

/* ---------- Step 2: Domain ---------- */

function StepDomain({
  platformDomain,
  setPlatformDomain,
  onSubmit,
  onBack,
  loading,
}: {
  platformDomain: string;
  setPlatformDomain: (v: string) => void;
  onSubmit: () => void;
  onBack: () => void;
  loading: boolean;
}) {
  const [useIp, setUseIp] = useState(false);
  const [touched, setTouched] = useState(false);

  const value = platformDomain.trim();
  const problem = useIp
    ? isIpAddress(value)
      ? null
      : t('authSetupDomainIpInvalid')
    : fieldError(setupSchema.shape.platformDomain, platformDomain);
  // Апексный домен покажет frostdeploy.<домен>, поддомен — сам себя: то же
  // правило, по которому сервер выбирает адрес панели (@fd/shared).
  const derived = useIp ? null : platformAddresses(value);

  const handleToggle = () => {
    setPlatformDomain('');
    setTouched(false);
    setUseIp((prev) => !prev);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!problem) onSubmit();
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">
          {useIp ? t('authSetupDomainIpTitle') : t('authSetupDomainTitle')}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {/* Прежний текст обещал доступ «по IP» — мира, где панель смотрит
              наружу на :9000, больше нет: она слушает 127.0.0.1 (аудит C-2). */}
          {useIp ? t('authSetupDomainIpSubtitle') : t('authSetupDomainSubtitle')}
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="platformDomain">
          {useIp ? t('authSetupDomainIpLabel') : t('authSetupDomainLabel')}
        </Label>
        <Input
          id="platformDomain"
          name="platformDomain"
          type="text"
          value={platformDomain}
          onChange={(e) => setPlatformDomain(e.target.value)}
          onBlur={() => setTouched(true)}
          autoComplete="off"
          spellCheck={false}
          // Плейсхолдер намеренно апексный: прежний `deploy.example.com`
          // подсказывал вводить поддомен, и тогда сайты уезжали на
          // `проект.deploy.example.com` вместо `проект.example.com` (QA F-08).
          placeholder={useIp ? '203.31.40.195' : 'example.com'}
          aria-invalid={touched && !!problem}
          aria-describedby={touched && problem ? 'platformDomain-error' : undefined}
        />
        {/* Состояние поля, а не разрушающее действие → `text-status-error`. */}
        {touched && problem && (
          <p id="platformDomain-error" className="text-sm text-status-error">
            {problem}
          </p>
        )}
      </div>

      {/* Что получится из введённого домена — до, а не после настройки. */}
      {derived && !problem && (
        <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3">
          <p className="text-xs font-medium text-muted-foreground">{t('authSetupDerivedTitle')}</p>
          <dl className="space-y-1.5 text-sm">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{t('authSetupDerivedPanel')}</dt>
              <dd className="font-mono text-xs">{derived.panel}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{t('authSetupDerivedPortal')}</dt>
              <dd className="font-mono text-xs">{derived.portal}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{t('authSetupDerivedSite')}</dt>
              <dd className="font-mono text-xs">{derived.site}</dd>
            </div>
          </dl>
          {derived.apexFree && (
            <p className="text-xs text-muted-foreground">
              {t('authSetupApexFreeLead')} <code className="font-mono">{value}</code>{' '}
              {t('authSetupApexFreeTail')}
            </p>
          )}
          {/* Фраза разорвана моноширинными `@` и `*` — это не украшение: без
              них строка перестаёт быть инструкцией для DNS-панели. */}
          <p className="text-xs text-muted-foreground">
            {t('authSetupDnsRecords')} <code className="font-mono">@</code>{' '}
            {t('authSetupDnsRecordsMid')} <code className="font-mono">*</code>
            {t('authSetupDnsRecordsTail')}
          </p>
          <p className="text-xs text-muted-foreground">{t('authSetupDnsFleetHint')}</p>
        </div>
      )}

      {useIp && <p className="text-xs text-status-warning">{t('authSetupNoDomainWarning')}</p>}

      <button
        type="button"
        // Кнопка нарисована не примитивом Button (это переключатель режима, а
        // не действие), поэтому кольцо фокуса описано руками — теми же
        // токенами, что у Button.
        className="rounded-sm text-sm text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={handleToggle}
      >
        {useIp ? t('authSetupHaveDomain') : t('authSetupNoDomain')}
      </button>

      <div className="flex justify-between pt-2">
        <Button type="button" variant="outline" onClick={onBack}>
          <ArrowLeft className="h-4 w-4" />
          {t('authSetupBack')}
        </Button>
        <Button type="submit" disabled={!!problem || loading}>
          {loading && <Loader2 className="h-4 w-4 animate-spin" />}
          {loading ? t('authSetupSubmitting') : t('authSetupSubmit')}
        </Button>
      </div>
    </form>
  );
}

/* ---------- Step 3: Done ---------- */

type DnsState = {
  checking: boolean;
  verified: boolean | null;
  actualIp?: string;
  serverIp?: string;
};

/**
 * Финальный экран (QA F-18).
 *
 * Раньше мастер заканчивался редиректом на `/`, и владелец оставался на
 * http://127.0.0.1:9000 — о том, что панель уже поднята на своём домене по
 * HTTPS, не говорилось ничего: ни ссылки, ни намёка, что туннель больше не
 * нужен. Это первый контакт с продуктом.
 *
 * Ожидание тут честное: сертификат Caddy берёт за 10–30 секунд, а если DNS ещё
 * не разошёлся — не возьмёт вовсе. Поэтому вместо бодрого «готово» панель
 * спрашивает СВОЙ сервер (тот же DNS-чек, что на странице настроек), указывает
 * ли домен на этот хост, и говорит, что делать, если нет.
 */
function StepDone({ result, onStay }: { result: SetupResult; onStay: () => void }) {
  const [dns, setDns] = useState<DnsState>({ checking: false, verified: null });

  const runDnsCheck = useCallback(async () => {
    if (!result.panelDomain) return;
    setDns({ checking: true, verified: null });
    try {
      const res = await verifyDns(result.panelDomain);
      setDns({
        checking: false,
        verified: res.verified,
        actualIp: res.actualIp,
        serverIp: res.serverIp,
      });
    } catch {
      // Провал самой проверки — не приговор домену: чаще всего это отсутствие
      // исходящего DNS с сервера. Так и скажем, вместо «не настроено».
      setDns({ checking: false, verified: null });
    }
  }, [result.panelDomain]);

  useEffect(() => {
    void runDnsCheck();
  }, [runDnsCheck]);

  const caddyProblem = result.caddyError ?? result.caddySkipped;

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-status-success" />
        <div>
          <h2 className="text-xl font-semibold">{t('authSetupDoneTitle')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('authSetupDoneSubtitle')}</p>
        </div>
      </div>

      {/* Спека 2026-09-06: манифест-поток GitHub App редиректит браузер на
          GitHub и обратно на https://<домен панели>/api/github-app/callback —
          а мастер до этой строки шёл через SSH-туннель на 127.0.0.1:9000,
          куда GitHub'у некуда возвращаться (PANEL_DOMAIN_REQUIRED в
          routes/github-app.ts). Поэтому подключение GitHub уехало на домен и
          происходит по инициативе панели при первом входе там, а не здесь. */}
      <p className="text-sm text-muted-foreground">{t('authSetupDoneNextGithub')}</p>

      {result.panelUrl ? (
        <>
          <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-4">
            <p className="text-sm text-muted-foreground">{t('authSetupDonePanelUrl')}</p>
            <a
              href={result.panelUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-2 font-mono text-sm font-medium text-link underline underline-offset-4"
            >
              {result.panelUrl}
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
            {result.portalDomain && (
              <p className="text-xs text-muted-foreground">
                {t('authSetupDonePortalLead')}{' '}
                <code className="font-mono">{result.portalDomain}</code>
              </p>
            )}
          </div>

          {/* Состояние DNS — единственное, что панель может проверить честно. */}
          {dns.checking && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('authSetupDnsChecking')}
            </p>
          )}

          {!dns.checking && dns.verified === true && (
            <p className="flex items-start gap-2 text-sm text-status-success">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t('authSetupDnsOk')}</span>
            </p>
          )}

          {!dns.checking && dns.verified === false && (
            <div className="space-y-2 rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm">
              <p className="flex items-start gap-2 font-medium text-status-warning">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                {t('authSetupDnsBadTitle')}
              </p>
              <p className="text-muted-foreground">
                {dns.actualIp
                  ? ru.authSetupDnsMismatch(dns.actualIp, dns.serverIp)
                  : ru.authSetupDnsNoRecord(dns.serverIp)}{' '}
                {t('authSetupDnsBadTail')}
              </p>
              <Button variant="outline" size="sm" onClick={() => void runDnsCheck()}>
                {t('authSetupDnsRecheck')}
              </Button>
            </div>
          )}

          {!dns.checking && dns.verified === null && (
            <p className="text-sm text-muted-foreground">{t('authSetupDnsUnknown')}</p>
          )}
        </>
      ) : (
        <div className="rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm text-muted-foreground">
          {t('authSetupDoneNoDomain')}
        </div>
      )}

      {/* Молчать об этом нельзя: применить конфиг Caddy могло не получиться. */}
      {caddyProblem && (
        // `status-error`, а не `destructive`: это отчёт о СОСТОЯНИИ (конфиг
        // Caddy не применился), а не разрушающее действие владельца. Разница
        // не только семантическая — в тёмной теме `--destructive` это заливка
        // #7f1d1d, то есть `bg-destructive/10` давал почти невидимый фон, а
        // `text-destructive` — нечитаемый заголовок.
        <div className="space-y-1 rounded-md border border-status-error/40 bg-status-error/10 p-3 text-sm">
          <p className="flex items-start gap-2 font-medium text-status-error">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            {t('authSetupCaddyFailedTitle')}
          </p>
          <p className="text-muted-foreground">{caddyProblem}</p>
          <p className="text-muted-foreground">{t('authSetupCaddyFailedHint')}</p>
        </div>
      )}

      {/* PLT-F3: мастер проходится через туннель на http://127.0.0.1:9000, и
          менеджер паролей сохраняет пароль ДЛЯ ЭТОГО адреса. Панель дальше
          живёт на домене — другой origin, там пароль не подставится. На живом
          прогоне 2026-08-30 владелец сгенерировал пароль менеджером, перешёл на
          домен и оказался перед формой входа без пароля; спасла только
          оставшаяся открытой вкладка 127.0.0.1. Предупреждаем до перехода. */}
      {result.panelUrl && (
        <div className="space-y-1 rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm">
          {/* Заголовок красится так же, как у соседнего предупреждения о DNS:
              одинаково выглядящие блоки не должны различаться цветом подписи. */}
          <p className="flex items-start gap-2 font-medium text-status-warning">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            {t('authSetupPasswordHandyTitle')}
          </p>
          {/* Адрес туннеля и имя аккаунта остаются литералами: их набирают
              руками, а не читают как речь — в словаре им не место. */}
          <p className="text-muted-foreground">
            {t('authSetupPasswordOriginLead')} <code className="font-mono">127.0.0.1:9000</code>{' '}
            {t('authSetupPasswordOriginMid')} <code className="font-mono">owner</code>.
          </p>
        </div>
      )}

      {result.caddyApplied && result.panelUrl && (
        <p className="text-sm text-muted-foreground">{t('authSetupTunnelDone')}</p>
      )}

      <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:justify-between">
        <Button variant="ghost" onClick={onStay}>
          {t('authSetupStayLocal')}
        </Button>
        {result.panelUrl && (
          <Button asChild>
            <a href={result.panelUrl} target="_blank" rel="noopener noreferrer">
              {t('authSetupOpenOnDomain')}
              <ExternalLink className="h-4 w-4" />
            </a>
          </Button>
        )}
      </div>
    </div>
  );
}

/* ---------- Main Setup Page ---------- */

export default function SetupPage() {
  const navigate = useNavigate();

  const [step, setStep] = useState(1);
  const [loading, setLoading] = useState(false);

  // Form state
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [platformDomain, setPlatformDomain] = useState('');
  const [result, setResult] = useState<SetupResult | null>(null);

  // Redirect if setup already completed
  useEffect(() => {
    checkSetupStatus()
      .then((data) => {
        if (data.completed) navigate('/', { replace: true });
      })
      .catch(() => {
        // Setup status endpoint failed — allow setup to proceed
      });
  }, [navigate]);

  const handleSubmit = useCallback(async () => {
    setLoading(true);
    try {
      const data = await setup({
        password,
        platformDomain: platformDomain.trim(),
        setupToken: setupToken.trim(),
      });
      setResult(data);
      setStep(3);
    } catch (err) {
      const error = err as Error & { status?: number; code?: string };
      if (error.status === 409) {
        navigate('/', { replace: true });
        return;
      }
      toast.error(mutationErrorText(error, t('authSetupFailed')));
    } finally {
      setLoading(false);
    }
  }, [password, platformDomain, setupToken, navigate]);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4 py-10">
      {/* Branding */}
      <div className="mb-10 flex flex-col items-center gap-3">
        <div className="flex items-center gap-2.5">
          <BrandMark className="h-8 w-auto text-accent-brand" />
          <span className="text-2xl font-bold tracking-tight">{BRAND_NAME}</span>
        </div>
        <p className="text-sm text-muted-foreground">{t('authSetupSubtitle')}</p>
      </div>

      {/* Step indicator */}
      <div className="mb-8">
        <StepIndicator current={step} />
      </div>

      {/* Card */}
      <Card className="w-full max-w-md p-6 shadow-lg sm:p-8">
        {step === 1 && (
          <StepPassword
            password={password}
            setPassword={setPassword}
            confirmPassword={confirmPassword}
            setConfirmPassword={setConfirmPassword}
            onNext={() => setStep(2)}
          />
        )}

        {step === 2 && (
          <div className="space-y-6">
            <div className="space-y-2">
              <Label htmlFor="setupToken">{t('authSetupTokenLabel')}</Label>
              <Input
                id="setupToken"
                name="setupToken"
                type="password"
                autoComplete="one-time-code"
                value={setupToken}
                onChange={(event) => setSetupToken(event.target.value)}
                placeholder={t('authSetupTokenPlaceholder')}
                required
              />
              <p className="text-xs text-muted-foreground">{t('authSetupTokenHint')}</p>
            </div>
            <StepDomain
              platformDomain={platformDomain}
              setPlatformDomain={setPlatformDomain}
              onSubmit={handleSubmit}
              onBack={() => setStep(1)}
              loading={loading || setupToken.trim().length === 0}
            />
          </div>
        )}

        {step === 3 && result && (
          <StepDone result={result} onStay={() => navigate('/', { replace: true })} />
        )}
      </Card>
    </div>
  );
}
