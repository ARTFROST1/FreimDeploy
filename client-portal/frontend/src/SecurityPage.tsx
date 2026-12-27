import { useState } from 'react';
import { Check, Copy, ExternalLink, Loader2, ShieldCheck } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  OtpInput,
} from '@fd/uikit';
import { setupTotp, enableTotp, disableTotp } from './api';
import { t } from './i18n';

/**
 * Where a client turns the second factor on.
 *
 * WHY IT EXISTS. The portal backend has had /totp/setup, /totp/enable and
 * /totp/disable for a while, and login already accepts a code — but nothing in
 * the product ever called them. "TOTP optional" with no way to opt in is not
 * optional, it is absent, so the hardening decision was only half delivered.
 *
 * The copy is deliberately plain. These are site owners' clients, not operators:
 * "приложение для кодов" lands, "TOTP-аутентификатор" does not.
 *
 * Enrolment is two steps for a reason that is not cosmetic. `setup` stores the
 * secret INACTIVE; only `enable`, which requires a live code, makes login start
 * demanding it. A client who abandons the flow halfway — closes the tab, cannot
 * find the app — is left exactly as they were rather than locked out of their
 * own site.
 */
export function SecurityPage({
  totpEnabled,
  onTotpChange,
}: {
  totpEnabled: boolean;
  onTotpChange: (enabled: boolean) => void;
}) {
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState('');
  const [copied, setCopied] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function begin() {
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      setSetup(await setupTotp(password));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('loginFailedGeneric'));
    } finally {
      setPending(false);
    }
  }

  async function confirm() {
    setPending(true);
    setError(null);
    try {
      await enableTotp(code, password);
      setSetup(null);
      setCode('');
      setPassword('');
      setNotice(t('totpEnabledOk'));
      onTotpChange(true);
    } catch {
      // Almost always clock drift on the phone rather than a typo, so the copy
      // points at that first.
      setError(t('totpBadCode'));
      setCode('');
    } finally {
      setPending(false);
    }
  }

  async function turnOff() {
    setPending(true);
    setError(null);
    try {
      await disableTotp(password);
      setDisabling(false);
      setPassword('');
      setNotice(t('totpDisabledOk'));
      onTotpChange(false);
    } catch {
      setError(t('totpDisableFailed'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-2xl space-y-6 p-6">
      <h1 className="text-xl font-semibold">{t('securityTitle')}</h1>

      <Card>
        <CardHeader>
          <div className="flex items-start justify-between gap-4">
            <div>
              <CardTitle className="flex items-center gap-2">
                <ShieldCheck className="size-4" />
                {t('totpSectionTitle')}
              </CardTitle>
              <CardDescription>{t('totpWhy')}</CardDescription>
            </div>
            <Badge variant={totpEnabled ? 'default' : 'secondary'} className="shrink-0">
              {totpEnabled ? t('totpOn') : t('totpOff')}
            </Badge>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {notice && <p className="text-sm text-status-success">{notice}</p>}
          {error && <p className="text-sm text-status-error">{error}</p>}

          {/* Off, and not mid-enrolment: offer to start. */}
          {!totpEnabled && !setup && (
            <div className="space-y-2">
              <Label htmlFor="security-totp-password">{t('currentPassword')}</Label>
              <Input
                id="security-totp-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
              />
              <Button onClick={begin} disabled={pending || !password}>
                {pending && <Loader2 className="animate-spin" />}
                {t('totpStart')}
              </Button>
            </div>
          )}

          {setup && (
            <div className="space-y-4">
              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">{t('totpStep1')}</p>
                <div className="flex items-center gap-2">
                  <Input readOnly value={setup.secret} className="font-mono text-xs" />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={() => {
                      void navigator.clipboard.writeText(setup.secret);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    }}
                  >
                    {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {copied ? t('totpCopied') : t('totpCopyKey')}
                  </Button>
                </div>
                {/* On a phone this link hands the secret straight to the
                    authenticator app, which is far less error-prone than typing
                    32 base32 characters by hand. */}
                <a
                  href={setup.otpauthUri}
                  className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
                >
                  {t('totpOpenLink')}
                  <ExternalLink className="size-3.5" />
                </a>
              </div>

              <div className="space-y-2">
                <Label htmlFor="security-totp-code">{t('totpStep2')}</Label>
                <OtpInput
                  id="security-totp-code"
                  value={code}
                  onChange={setCode}
                  aria-label={t('totpStep2')}
                />
              </div>

              <div className="flex items-center gap-2">
                <Button onClick={confirm} disabled={code.length !== 6 || pending}>
                  {pending && <Loader2 className="animate-spin" />}
                  {t('totpConfirm')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setSetup(null);
                    setCode('');
                    setPassword('');
                  }}
                >
                  {t('totpCancel')}
                </Button>
              </div>
            </div>
          )}

          {totpEnabled && !disabling && (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">{t('totpLostPhone')}</p>
              <Button type="button" variant="outline" onClick={() => setDisabling(true)}>
                {t('totpDisable')}
              </Button>
            </div>
          )}

          {disabling && (
            <div className="space-y-3 rounded-md border border-border bg-muted/30 p-3">
              <div>
                <p className="text-sm font-medium">{t('totpDisableTitle')}</p>
                <p className="text-sm text-muted-foreground">{t('totpDisableWhy')}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="security-disable-password">{t('currentPassword')}</Label>
                <Input
                  id="security-disable-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <div className="flex items-center gap-2">
                <Button variant="destructive" onClick={turnOff} disabled={!password || pending}>
                  {pending && <Loader2 className="animate-spin" />}
                  {t('totpDisable')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setDisabling(false);
                    setPassword('');
                  }}
                >
                  {t('totpCancel')}
                </Button>
              </div>
            </div>
          )}

          {/* A2 (каталог-UX): собственной кнопки «назад» больше нет — путь
              назад ведёт хлебная крошка единого хедера App (hash-роут '#/'). */}
        </CardContent>
      </Card>
    </div>
  );
}
