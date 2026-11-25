// Отдел ISB (секретный): команды /role add|remove и передача публикаций форума на рассмотрение руководству.
const {
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
  SlashCommandBuilder, MessageFlags, AuditLogEvent,
} = require('discord.js');

module.exports = function createIsb(client, cfg) {
  const { guildId, ids, roles, adminRoleIds = [], store, colors, sendDM } = cfg;
  const S = store.data;
  S.threads ??= {}; // id публикации -> { status: pending|approved|denied, reviewId }
  const locks = new Set();
  const pending = new Map(); // userId -> { by, reason, until }: кто и почему менял роль командой
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });
  const guild = () => client.guilds.cache.get(guildId);
  const isLeader = (m) => !!m && [roles.leader, roles.deputy, ...adminRoleIds].some((id) => m.roles.cache.has(id));
  const NO = '❌ Недостаточно прав.';

  const commands = [
    new SlashCommandBuilder().setName('role').setDescription('Управление ролями отдела')
      .addSubcommand((sc) => sc.setName('add').setDescription('Добавить роль сотрудника отдела')
        .addUserOption((o) => o.setName('ник').setDescription('Участник').setRequired(true))
        .addStringOption((o) => o.setName('отдел').setDescription('Отдел').setRequired(true).addChoices({ name: 'ISB', value: 'ISB' }))
        .addStringOption((o) => o.setName('причина').setDescription('Причина (необязательно)').setMaxLength(300)))
      .addSubcommand((sc) => sc.setName('remove').setDescription('Снять роль сотрудника отдела')
        .addUserOption((o) => o.setName('ник').setDescription('Участник').setRequired(true))
        .addStringOption((o) => o.setName('отдел').setDescription('Отдел').setRequired(true).addChoices({ name: 'ISB', value: 'ISB' }))
        .addStringOption((o) => o.setName('причина').setDescription('Причина (необязательно)').setMaxLength(300))),
  ];

  const owns = (i) => (i.isChatInputCommand() && i.commandName === 'role') || String(i.customId ?? '').startsWith('isb_');

  // ---------- /role add | remove ----------
  async function handleRole(i) {
    if (!isLeader(i.member)) return i.reply(ephemeral(NO));
    const add = i.options.getSubcommand() === 'add';
    const user = i.options.getUser('ник', true);
    const reason = i.options.getString('причина') ?? '';
    const member = await i.guild.members.fetch(user.id).catch(() => null);
    if (!member) return i.reply(ephemeral('❌ Участник не найден на сервере.'));
    if (member.roles.cache.has(roles.member) === add) {
      return i.reply(ephemeral(add ? 'ℹ️ Эта роль у участника уже есть.' : 'ℹ️ У участника нет этой роли.'));
    }
    pending.set(user.id, { by: i.user.id, reason, until: Date.now() + 60_000 });
    try {
      await (add ? member.roles.add(roles.member, `ISB: ${i.user.tag}`) : member.roles.remove(roles.member, `ISB: ${i.user.tag}`));
    } catch (e) {
      pending.delete(user.id);
      console.error('ISB: роль:', e.message);
      return i.reply(ephemeral('❌ Не удалось изменить роль (проверьте права бота).'));
    }
    await i.reply({
      embeds: [new EmbedBuilder().setColor(add ? colors.ok : colors.no)
        .setTitle(add ? '✅ Роль выдана' : '✅ Роль снята')
        .setDescription(`<@${user.id}> — **ISB**${reason ? `\n📄 Причина: ${reason}` : ''}`)],
      flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] },
    });
  }

  // ---------- Уведомление в ЛС при выдаче/снятии роли (любым способом) ----------
  client.on('guildMemberUpdate', async (o, n) => {
    if (n.guild.id !== guildId || n.user.bot || o.partial) return;
    const had = o.roles.cache.has(roles.member), has = n.roles.cache.has(roles.member);
    if (had === has) return;
    const info = pending.get(n.id);
    pending.delete(n.id);
    const fresh = info && info.until > Date.now() ? info : null;
    const embed = new EmbedBuilder()
      .setColor(has ? colors.ok : colors.no)
      .setTitle(has ? '🕶️ Вы назначены в отдел ISB' : '🚪 Вы исключены из отдела ISB')
      .setDescription(has
        ? 'Вы были назначены сотрудником отдела **ISB**.\n\n🔒 Отдел секретный — никому не рассказывайте о нём и о своей принадлежности к нему.'
        : 'Вы были исключены из отдела **ISB**. Доступ к материалам отдела закрыт.\n\n🔒 Информация об отделе остаётся конфиденциальной.')
      .addFields(
        { name: has ? '👤 Назначил' : '👤 Исключил', value: fresh ? `<@${fresh.by}>` : 'Руководство отдела', inline: true },
        ...(fresh?.reason ? [{ name: '📄 Причина', value: fresh.reason }] : [])
      )
      .setFooter({ text: 'ПД РКШД' }).setTimestamp();
    await sendDM(n.id, { embeds: [embed] });
  });

  // ---------- Публикации форума: тег «Передано» от руководства ----------
  const tagByName = (forum, name) => forum?.availableTags?.find((t) => t.name.toLowerCase() === name.toLowerCase());
  const getForum = () => client.channels.fetch(ids.forumChannel).catch(() => null);

  async function executorOf(t) {
    const logs = await t.guild.fetchAuditLogs({ type: AuditLogEvent.ThreadUpdate, limit: 10 }).catch(() => null);
    return logs?.entries.find((e) => e.targetId === t.id && Date.now() - e.createdTimestamp < 30_000)?.executor ?? null;
  }

  async function forward(t, exec) {
    const starter = await t.fetchStarterMessage().catch(() => null);
    const link = starter?.url ?? t.url;
    const files = starter ? [...starter.attachments.values()] : [];
    const image = files.find((f) => f.contentType?.startsWith('image/'));
    const others = files.filter((f) => f !== image).map((f) => `[${f.name}](${f.url})`);
    const embed = new EmbedBuilder().setColor(colors.main)
      .setTitle(`📨 ${t.name}`.slice(0, 256))
      .setDescription((starter?.content || '*Без текста*').slice(0, 4000))
      .addFields(
        { name: '✍️ Автор', value: t.ownerId ? `<@${t.ownerId}>` : '—', inline: true },
        { name: '📤 Передал', value: `<@${exec.id}>`, inline: true },
        ...(others.length ? [{ name: '📎 Вложения', value: others.join('\n').slice(0, 1024) }] : [])
      )
      .setFooter({ text: 'Статус: ожидает решения' }).setTimestamp();
    if (image) embed.setImage(image.url);
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`isb_ok:${t.id}`).setLabel('Одобрить').setStyle(ButtonStyle.Success).setEmoji('✅'),
      new ButtonBuilder().setCustomId(`isb_no:${t.id}`).setLabel('Отказать').setStyle(ButtonStyle.Danger).setEmoji('❌')
    );
    const ch = await client.channels.fetch(ids.reviewChannel);
    const msg = await ch.send({ content: `🔗 **Публикация:** ${link}`, embeds: [embed], components: [row], allowedMentions: { parse: [] } });
    S.threads[t.id] = { status: 'pending', reviewId: msg.id };
    store.saveNow();
  }

  client.on('threadUpdate', async (o, t) => {
    if (t.guildId !== guildId || t.parentId !== ids.forumChannel || locks.has(t.id)) return;
    const tag = tagByName(t.parent ?? (await getForum()), 'Передано');
    if (!tag || !t.appliedTags.includes(tag.id)) return;
    if (o && !o.partial && o.appliedTags?.includes(tag.id)) return; // тег стоял и раньше
    const rec = S.threads[t.id];
    if (rec && (rec.status === 'pending' || rec.status === 'approved')) return;
    locks.add(t.id);
    try {
      await sleep(1500); // запись аудита появляется не мгновенно
      const exec = await executorOf(t);
      const m = exec && (await t.guild.members.fetch(exec.id).catch(() => null));
      if (!isLeader(m)) return console.warn('ISB: тег «Передано» поставлен не руководством или аудит недоступен — игнорирую.');
      await forward(t, exec);
    } catch (e) {
      console.error('ISB: передача публикации:', e.message);
    } finally {
      locks.delete(t.id);
    }
  });

  const openThread = async (t) => { if (t.archived) await t.setArchived(false); return t; };

  async function handleButton(i) {
    const [action, tid] = i.customId.split(':');
    if (!isLeader(i.member)) return i.reply(ephemeral(NO));
    const rec = S.threads[tid];
    if (!rec || rec.status !== 'pending') return i.reply(ephemeral('⏳ Эта публикация уже обработана.'));

    if (action === 'isb_ok') {
      const modal = new ModalBuilder().setCustomId(`isb_verdict:${tid}`).setTitle('Вердикт');
      modal.addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('text').setLabel('Вердикт').setStyle(TextInputStyle.Paragraph).setMinLength(1).setMaxLength(1500).setRequired(true)));
      return i.showModal(modal);
    }
    // Отказ: Передано → Отказано
    if (locks.has(tid)) return i.reply(ephemeral('⏳ Публикация обрабатывается.'));
    locks.add(tid);
    try {
      await i.deferUpdate();
      const t = await client.channels.fetch(tid).catch(() => null);
      if (t) {
        const forum = t.parent ?? (await getForum());
        const pass = tagByName(forum, 'Передано'), no = tagByName(forum, 'Отказано');
        const next = t.appliedTags.filter((id) => id !== pass?.id);
        if (no && !next.includes(no.id)) next.push(no.id);
        await openThread(t);
        await t.setAppliedTags(next.slice(0, 5), `ISB: отказ (${i.user.tag})`).catch((e) => console.error('ISB: тег «Отказано»:', e.message));
      }
      rec.status = 'denied'; store.saveNow();
      const embed = EmbedBuilder.from(i.message.embeds[0]).setColor(colors.no).setFooter({ text: 'Статус: отказано' })
        .addFields({ name: '⚖️ Решение', value: `❌ Отказано — <@${i.user.id}>` });
      await i.message.edit({ embeds: [embed], components: [] });
    } catch (e) {
      console.error('ISB: отказ:', e.message);
      await i.followUp(ephemeral('❌ Не удалось обработать отказ.')).catch(() => {});
    } finally {
      locks.delete(tid);
    }
  }

  async function handleVerdict(i) {
    const tid = i.customId.split(':')[1];
    if (!isLeader(i.member)) return i.reply(ephemeral(NO));
    const rec = S.threads[tid];
    if (!rec || rec.status !== 'pending' || locks.has(tid)) return i.reply(ephemeral('⏳ Эта публикация уже обработана.'));
    locks.add(tid);
    try {
      await i.deferUpdate();
      const text = i.fields.getTextInputValue('text').trim();
      const t = await client.channels.fetch(tid).catch(() => null);
      if (!t) throw new Error('публикация не найдена');
      await openThread(t);
      await t.send({
        content: `<@&${roles.leader}> <@&${roles.deputy}>`,
        embeds: [new EmbedBuilder().setColor(colors.ok).setTitle(`⚖️ Вердикт от рук-во ${i.member.displayName}:`).setDescription(text).setTimestamp()],
        allowedMentions: { roles: [roles.leader, roles.deputy] },
      });
      rec.status = 'approved'; store.saveNow();
      const embed = EmbedBuilder.from(i.message.embeds[0]).setColor(colors.ok).setFooter({ text: 'Статус: одобрено' })
        .addFields({ name: '⚖️ Решение', value: `✅ Одобрено — <@${i.user.id}>` });
      await i.message.edit({ embeds: [embed], components: [] });
    } catch (e) {
      console.error('ISB: вердикт:', e.message);
      await i.followUp(ephemeral('❌ Не удалось отправить вердикт. Попробуйте ещё раз.')).catch(() => {});
    } finally {
      locks.delete(tid);
    }
  }

  async function handle(i) {
    if (i.isChatInputCommand()) return handleRole(i);
    if (i.isButton()) return handleButton(i);
    if (i.isModalSubmit()) return handleVerdict(i);
  }

  // Создаёт теги «Передано» и «Отказано» в форуме, если их нет
  async function init() {
    const forum = await getForum();
    if (!forum?.availableTags) return console.error('ISB: форум публикаций не найден.');
    const missing = ['Передано', 'Отказано'].filter((n) => !tagByName(forum, n));
    if (!missing.length) return;
    await forum.setAvailableTags([...forum.availableTags, ...missing.map((name) => ({ name }))]).catch((e) => console.error('ISB: теги форума:', e.message));
  }

  return { commands, owns, handle, init };
};
