// ===================== СПИСКИ СОТРУДНИКОВ ОТДЕЛОВ =====================
// В каждом канале бот ведёт сообщение(я) со списком отдела: руководство и сотрудники.
// Список обновляется сам: при смене ролей, при уходе участника, раз в 10 минут и при запуске.
const { EmbedBuilder } = require('discord.js');

module.exports = function createDeptLists(client, cfg) {
  const { guildId, lists, loadMembers, nickOf, colors } = cfg;
  const LIMIT = 3800; // лимит описания embed — 4096
  const state = new Map(); // key -> { lastKey, lastAt, running }
  const allRoles = new Set(lists.flatMap((l) => [l.leaderRoleId, l.deputyRoleId, l.memberRoleId]));
  const line = (m) => `<@${m.id}> — \`${nickOf(m)}\``;
  const byName = (a, b) => a.displayName.localeCompare(b.displayName, 'ru');

  /** Блоки списка: руководство (лидер, зам) и остальные сотрудники отдела. */
  function blocks(guild, l) {
    const humans = [...guild.members.cache.values()].filter((m) => !m.user.bot);
    const has = (m, id) => m.roles.cache.has(id);
    const leaders = humans.filter((m) => has(m, l.leaderRoleId)).sort(byName);
    const deputies = humans.filter((m) => has(m, l.deputyRoleId) && !has(m, l.leaderRoleId)).sort(byName);
    const shown = new Set([...leaders, ...deputies].map((m) => m.id));
    const staff = humans.filter((m) => has(m, l.memberRoleId) && !shown.has(m.id)).sort(byName);
    const mk = (title, arr, empty) => ({ title, count: arr.length, lines: arr.length ? arr.map(line) : [`*${empty}*`] });
    return [mk('👑 Лидер отдела', leaders, 'Не назначен.'), mk('🛡️ Заместители', deputies, 'Не назначены.'), mk('👥 Сотрудники', staff, 'Сотрудников пока нет.')];
  }

  /** Режет блоки на страницы, чтобы каждая влезала в один embed. */
  function pages(guild, l) {
    const out = [];
    let cur = '';
    const flush = () => { if (cur) out.push(cur); cur = ''; };
    for (const b of blocks(guild, l)) {
      const head = `### ${b.title}${b.count ? ` — ${b.count}` : ''}`;
      if (cur && cur.length + head.length + b.lines[0].length + 4 > LIMIT) flush();
      cur += (cur ? '\n\n' : '') + head;
      for (const t of b.lines) {
        if (cur.length + t.length + 1 > LIMIT) { flush(); cur = `### ${b.title} (продолжение)`; }
        cur += '\n' + t;
      }
    }
    flush();
    return out;
  }

  async function update(l) {
    const st = state.get(l.key) ?? { lastKey: '', lastAt: 0, running: false };
    state.set(l.key, st);
    if (st.running) return;
    st.running = true;
    try {
      const guild = client.guilds.cache.get(guildId);
      const channel = guild && (await client.channels.fetch(l.channelId).catch(() => null));
      if (!channel) return console.error(`Список «${l.title}»: канал не найден (${l.channelId}).`);
      await loadMembers(guild);

      const texts = pages(guild, l);
      const key = texts.join('\u0000');
      if (key === st.lastKey && Date.now() - st.lastAt < 60 * 60 * 1000) return; // не изменилось — Discord не трогаем

      const marker = `dl:${l.key}`;
      const embeds = texts.map((text, k) => {
        const e = new EmbedBuilder().setColor(l.color ?? colors.main).setTitle(texts.length > 1 ? `${l.title} (${k + 1}/${texts.length})` : l.title).setDescription(text);
        if (k === texts.length - 1) e.setFooter({ text: `Обновляется автоматически • ${marker}` }).setTimestamp();
        return e;
      });

      // Свои прежние сообщения этого списка — по порядку: правим, недостающие добавляем, лишние удаляем
      const messages = await channel.messages.fetch({ limit: 50 });
      const mine = [...messages.values()]
        .filter((m) => m.author.id === client.user.id && m.embeds[0]?.title?.startsWith(l.title))
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
      for (let k = 0; k < embeds.length; k++) {
        const payload = { embeds: [embeds[k]], allowedMentions: { parse: [] } };
        if (mine[k]) await mine[k].edit(payload);
        else await channel.send(payload);
      }
      for (const extra of mine.slice(embeds.length)) await extra.delete().catch(() => {});
      st.lastKey = key;
      st.lastAt = Date.now();
    } catch (err) {
      console.error(`Список «${l.title}»: не удалось обновить:`, err.message);
    } finally {
      st.running = false;
    }
  }

  const updateAll = () => Promise.allSettled(lists.map(update));

  // Частые события (пачка смен ролей) склеиваем в одно обновление
  let timer = null;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(updateAll, 3000);
    timer.unref?.();
  };

  client.on('guildMemberUpdate', (oldM, newM) => {
    if (newM.guild.id !== guildId) return;
    const changed = oldM.partial || [...allRoles].some((id) => oldM.roles.cache.has(id) !== newM.roles.cache.has(id));
    if (changed) schedule();
  });
  client.on('guildMemberRemove', (member) => {
    if (member.guild.id === guildId && member.roles?.cache && [...allRoles].some((id) => member.roles.cache.has(id))) schedule();
  });

  async function init() {
    await updateAll();
    const t = setInterval(updateAll, 10 * 60 * 1000);
    t.unref?.();
  }

  return { init, updateAll, _internals: { pages, blocks } };
};
