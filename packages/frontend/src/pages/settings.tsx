/*
 * Settings keeps only what this stage implements: account identity, the profile and
 * privacy editor, the connection explanation and sign-out. Nothing decorative.
 */
import { useState } from 'react';
import { Button, Field, Input, Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import { ApiError, api, describeError } from '../api.ts';
import { forgetFingerprint, rememberedFingerprint, saveProfile, signOut } from '../session.ts';
import { sessionStore } from '../stores.ts';
import { formatJoined } from '../format.ts';
import { navigate } from '../router.tsx';
import { AvatarField, BioField, NicknameField, PrivacyFields, draftFrom, type ProfileDraft } from '../profile-fields.tsx';
import { ConfirmDialog, FormError, PageHeader } from '../ui.tsx';

const useStyles = makeStyles({
  body: { flexGrow: 1, overflowY: 'auto', padding: '16px', display: 'flex', flexDirection: 'column', gap: '24px', maxWidth: '720px', width: '100%' },
  section: { display: 'flex', flexDirection: 'column', gap: '12px' },
  sectionTitle: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  card: {
    display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px',
    border: '1px solid ' + tokens.colorNeutralStroke2, borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground1,
  },
  kv: { display: 'flex', gap: '12px', minWidth: 0, flexWrap: 'wrap' },
  key: { color: tokens.colorNeutralForeground3, minWidth: '72px' },
  actions: { display: 'flex', gap: '8px', flexWrap: 'wrap' },
  hint: { color: tokens.colorNeutralForeground3 },
});

export function SettingsPage() {
  const styles = useStyles();
  const profile = sessionStore.get().profile!;
  const [draft, setDraft] = useState<ProfileDraft>(() => draftFrom(profile));
  const [usernameDraft, setUsernameDraft] = useState(profile.username);
  const [renamesLeft, setRenamesLeft] = useState(profile.username_changes_remaining ?? 3);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signOutBusy, setSignOutBusy] = useState(false);
  const [fingerprint, setFingerprint] = useState<string | null>(() => rememberedFingerprint());

  const save = async () => {
    setBusy(true);
    setProblem('');
    setNotice('');
    setErrors({});
    try {
      const renaming = usernameDraft.trim() !== profile.username;
      const updated = await api.updateProfile({
        ...(renaming ? { username: usernameDraft.trim() } : {}),
        nickname: draft.nickname, bio: draft.bio, avatar: draft.avatar, privacy: draft.privacy,
      });
      saveProfile(updated);
      setDraft(draftFrom(updated));
      setUsernameDraft(updated.username);
      if (typeof updated.username_changes_remaining === 'number') setRenamesLeft(updated.username_changes_remaining);
      setNotice(renaming ? '用户名与资料已更新' : '资料已保存');
    } catch (error) {
      if (error instanceof ApiError && Object.keys(error.fields).length) {
        const mapped: Record<string, string> = {};
        for (const key of Object.keys(error.fields)) {
          mapped[key] = key === 'nickname' ? '昵称不合法' : key === 'bio' ? '简介不合法'
            : key === 'username' ? (error.code === 'username_unavailable' ? '这个用户名已被占用' : '用户名格式不符合规则')
              : '可见范围不合法';
        }
        setErrors(mapped);
      } else setProblem(describeError(error));
    } finally { setBusy(false); }
  };

  const leave = async () => {
    setSignOutBusy(true);
    await signOut();
    setSignOutBusy(false);
    setSignOutOpen(false);
    navigate('/login', { replace: true });
  };

  return (
    <>
      <PageHeader title="设置" subtitle="账号信息、资料可见范围与连接说明" />
      <div className={styles.body}>
        <section className={styles.section}>
          <Text className={styles.sectionTitle}>账号</Text>
          <div className={styles.card}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <AvatarField value={draft.avatar} error={errors.avatar ?? ''}
                onChange={avatar => setDraft(previous => ({ ...previous, avatar }))} />
            </div>
            <Field label="用户名" validationState={errors.username ? 'error' : 'none'} validationMessage={errors.username ?? null}
              hint={'公开身份，好友靠它找到你。1–39 位字母、数字与单个连字符；大小写按你写的保留；每天最多修改 3 次，今天还剩 ' + renamesLeft + ' 次。'}>
              <Input value={usernameDraft} autoComplete="off" onChange={(_, data) => setUsernameDraft(data.value)} />
            </Field>
            <div className={styles.kv}><Text className={styles.key}>加入时间</Text><Text>{formatJoined(profile.joined_at)}</Text></div>
            <NicknameField username={profile.username} value={draft.nickname} error={errors.nickname ?? ''}
              onChange={nickname => setDraft(previous => ({ ...previous, nickname }))} />
            <BioField value={draft.bio} error={errors.bio ?? ''}
              onChange={bio => setDraft(previous => ({ ...previous, bio }))} />
          </div>
        </section>

        <section className={styles.section}>
          <Text className={styles.sectionTitle}>资料可见范围</Text>
          <div className={styles.card}>
            <PrivacyFields privacy={draft.privacy} onChange={privacy => setDraft(previous => ({ ...previous, privacy }))} />
          </div>
        </section>

        <FormError message={problem} />
        {notice ? <Text size={200} style={{ color: tokens.colorPaletteGreenForeground1 }}>{notice}</Text> : null}
        <div className={styles.actions}>
          <Button appearance="primary" disabled={busy} onClick={() => void save()}
            icon={busy ? <Spinner size="tiny" /> : null}>{busy ? '保存中…' : '保存资料'}</Button>
          <Button appearance="secondary" onClick={() => {
            const current = sessionStore.get().profile!;
            setDraft(draftFrom(current)); setUsernameDraft(current.username);
            setErrors({}); setProblem(''); setNotice('');
          }}>撤销修改</Button>
        </div>

        <section className={styles.section}>
          <Text className={styles.sectionTitle}>连接说明</Text>
          <div className={styles.card}>
            <Text size={200} className={styles.hint}>
              消息通过设备密钥封装后经加密连接发送。服务端持有可解密的会话密钥用于多端同步与历史拉取，
              但密钥材料与业务数据分开存放，管理端没有任何解密入口。
            </Text>
            <Text size={200} className={styles.hint}>
              连接状态只在“消息”页顶部提示；断线时页面保留缓存，重连后自动补偿缺失消息与未读数。
            </Text>
            <div className={styles.kv}>
              <Text className={styles.key}>服务器指纹</Text>
              <Text size={200} style={{ fontFamily: 'ui-monospace, Consolas, monospace', overflowWrap: 'anywhere' }}>
                {fingerprint ?? '尚未记录（下次连接时记录）'}
              </Text>
            </div>
            <Text size={200} className={styles.hint}>
              首次连接时记住服务端公钥指纹，之后指纹变化会中止连接。服务器换过密钥时清除它，再重新登录。
            </Text>
            <div className={styles.actions}>
              <Button appearance="secondary" onClick={() => { forgetFingerprint(); setFingerprint(null); }}>清除已记住的指纹</Button>
            </div>
          </div>
        </section>

        <section className={styles.section}>
          <Text className={styles.sectionTitle}>会话</Text>
          <div className={styles.card}>
            <Text size={200} className={styles.hint}>退出会撤销当前设备的登录会话，并保留本机设备标识以便下次登录。</Text>
            <div className={styles.actions}>
              <Button appearance="secondary" onClick={() => setSignOutOpen(true)}>退出登录</Button>
            </div>
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={signOutOpen}
        options={{
          title: '退出登录', message: '退出后需要重新登录才能收发消息。',
          confirmLabel: '退出', busy: signOutBusy,
        }}
        onCancel={() => setSignOutOpen(false)}
        onConfirm={() => void leave()}
      />
    </>
  );
}
