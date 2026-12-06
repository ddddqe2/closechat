/*
 * First-run TOTP key display. The key is shown without spaces because authenticator apps
 * treat spaces inconsistently, and the otpauth URI lets desktop apps import it directly.
 * The server clock is shown because a TOTP code is only valid inside a 30-second window:
 * a device two minutes behind rejects every code its owner can produce.
 */
import { useEffect, useRef, useState } from 'react';
import { Text, makeStyles, tokens } from '@fluentui/react-components';
import { otpauthUri } from './totp.ts';

const useStyles = makeStyles({
  block: {
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', wordBreak: 'break-all',
    backgroundColor: tokens.colorNeutralBackground3, padding: '8px 10px', borderRadius: tokens.borderRadiusMedium,
    userSelect: 'all',
  },
  group: { display: 'flex', flexDirection: 'column', gap: '6px' },
  hint: { color: tokens.colorNeutralForeground3 },
  clock: { color: tokens.colorNeutralForeground2, fontVariantNumeric: 'tabular-nums' },
  warn: { color: tokens.colorPaletteRedForeground1 },
});

export function TotpSetup({ secret, account, serverTimeMs }: { secret: string; account: string; serverTimeMs?: number | undefined }) {
  const styles = useStyles();
  const anchor = useRef({ browser: Date.now(), server: serverTimeMs ?? Date.now() });
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (!secret) {
    return <Text size={200} className={styles.hint}>正在生成验证器密钥…</Text>;
  }
  const serverNow = anchor.current.server + (tick - anchor.current.browser);
  const remaining = 30 - (Math.floor(serverNow / 1000) % 30);
  const clock = new Date(serverNow).toLocaleTimeString('zh-CN', { hour12: false });
  return (
    <div className={styles.group}>
      <Text size={200}>验证器密钥（无空格，复制这一串）</Text>
      <div className={styles.block}>{secret}</div>
      <Text size={100} className={styles.hint}>验证器参数固定为 6 位、30 秒、SHA-1；分组空格只用于阅读。</Text>
      <Text size={100} className={styles.hint} style={{ wordBreak: 'break-all' }}>{otpauthUri(secret, account || 'admin')}</Text>
      <Text size={200} className={styles.clock}>服务器时间 {clock} · 当前验证码窗口剩余 {remaining} 秒</Text>
      <Text size={100} className={styles.hint}>
        验证码由验证器所在设备按键自己的时钟生成；设备与服务器相差超过 30 秒时，任何验证码都会被拒绝。
      </Text>
    </div>
  );
}
/** Ticking server clock; a TOTP code is only valid inside the window this clock defines. */
export function ServerClock({ serverTimeMs }: { serverTimeMs?: number | undefined }) {
  const styles = useStyles();
  const anchor = useRef({ browser: Date.now(), server: serverTimeMs ?? Date.now() });
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const now = anchor.current.server + (tick - anchor.current.browser);
  const remaining = 30 - (Math.floor(now / 1000) % 30);
  return (
    <Text size={100} className={styles.clock}>
      服务器时间 {new Date(now).toLocaleTimeString('zh-CN', { hour12: false })} · 验证码窗口剩余 {remaining} 秒
    </Text>
  );
}
