require('dotenv').config();

const { Telegraf, Markup } = require('telegraf');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { exec, spawn } = require('child_process');

const bot = new Telegraf(process.env.BOT_TOKEN);

const MAX_SIZE = 20 * 1024 * 1024;
const TEMP_DIR = path.join(__dirname, 'temp');
let users = {};

// 📁 Создание папки temp
if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR);
}

// ═══════════════════════════════════════
// 📋 ЛОГИРОВАНИЕ
// ═══════════════════════════════════════

const LOG_FILE = path.join(__dirname, 'bot.log');

function log(level, message) {
    const time = new Date().toISOString();
    const line = `[${time}] [${level}] ${message}`;
    console.log(line);
    fs.appendFileSync(LOG_FILE, line + '\n');
}

// Логирование каждого действия
bot.use((ctx, next) => {
    const user = ctx.from;
    if (user) {
        const name = user.username
            ? `@${user.username}`
            : `${user.first_name || ''} ${user.last_name || ''}`.trim();

        const text = ctx.message?.text || 'файл/медиа';
        log('INFO', `[${user.id}] ${name}: ${text}`);
    }
    return next();
});

// ═══════════════════════════════════════
// 🛠 УТИЛИТЫ
// ═══════════════════════════════════════

// 📥 Скачать файл
async function downloadFile(url, filePath) {
    const res = await axios({ url, method: 'GET', responseType: 'stream' });
    return new Promise((resolve, reject) => {
        const stream = res.data.pipe(fs.createWriteStream(filePath));
        stream.on('finish', resolve);
        stream.on('error', reject);
    });
}

// 🎬 FFmpeg с прогрессом
function runFFmpeg(args, ctx, progressMsg) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args);

        let duration = 0;
        let lastPercent = -1;
        let lastUpdate = 0;

        proc.stderr.on('data', async (data) => {
            const str = data.toString();

            // Получаем длительность
            const durMatch = str.match(/Duration:\s*(\d+):(\d+):(\d+)/);
            if (durMatch) {
                duration =
                    parseInt(durMatch[1]) * 3600 +
                    parseInt(durMatch[2]) * 60 +
                    parseInt(durMatch[3]);
            }

            // Получаем текущее время
            const timeMatch = str.match(/time=(\d+):(\d+):(\d+)/);
            if (timeMatch && duration > 0) {
                const current =
                    parseInt(timeMatch[1]) * 3600 +
                    parseInt(timeMatch[2]) * 60 +
                    parseInt(timeMatch[3]);

                const percent = Math.min(Math.floor((current / duration) * 100), 99);
                const now = Date.now();

                // Обновляем не чаще раза в 3 секунды
                if (percent !== lastPercent && now - lastUpdate > 3000) {
                    lastPercent = percent;
                    lastUpdate = now;

                    const filled = Math.floor(percent / 5);
                    const empty = 20 - filled;
                    const bar =
                        '▓'.repeat(filled) +
                        '░'.repeat(empty);

                    try {
                        await ctx.telegram.editMessageText(
                            progressMsg.chat.id,
                            progressMsg.message_id,
                            null,
                            `⏳ Обработка...\n\n${bar} ${percent}%`
                        );
                    } catch (e) {
                        // Игнорируем ошибки редактирования
                    }
                }
            }
        });

        proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`FFmpeg exit code: ${code}`));
        });

        proc.on('error', reject);
    });
}

// Простой запуск без прогресса
function run(cmd) {
    return new Promise((resolve, reject) => {
        exec(cmd, (err, stdout, stderr) => {
            if (err) {
                log('ERROR', `FFmpeg: ${stderr}`);
                reject(err);
            } else {
                resolve();
            }
        });
    });
}

// ⏱ Парсинг времени
function parseTime(t) {
    const trimmed = t.trim();

    // Просто число = секунды
    if (/^\d+$/.test(trimmed)) return parseInt(trimmed);

    const p = trimmed.split(':').map(Number);
    if (p.some(isNaN)) return null;

    if (p.length === 2) return p[0] * 60 + p[1];
    if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
    return null;
}

// 🗑 Безопасное удаление
function safeDelete(filePath) {
    try {
        if (filePath && fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
            log('INFO', `Удалён: ${path.basename(filePath)}`);
        }
    } catch (e) {
        log('ERROR', `Ошибка удаления ${filePath}: ${e.message}`);
    }
}

// 🧹 Очистка данных пользователя
function cleanUser(userId) {
    const user = users[userId];
    if (user && user.input) {
        safeDelete(user.input);
    }
    delete users[userId];
}

// ═══════════════════════════════════════
// 🧹 АВТО-УДАЛЕНИЕ (раз в час)
// ═══════════════════════════════════════

setInterval(() => {
    log('INFO', '🧹 Запуск авто-очистки...');
    let deleted = 0;

    try {
        const files = fs.readdirSync(TEMP_DIR);
        const now = Date.now();

        files.forEach((file) => {
            const filePath = path.join(TEMP_DIR, file);
            try {
                const stats = fs.statSync(filePath);
                // Удаляем файлы старше 1 часа
                if (now - stats.mtimeMs > 3600000) {
                    fs.unlinkSync(filePath);
                    deleted++;
                }
            } catch (e) {
                log('ERROR', `Очистка ${file}: ${e.message}`);
            }
        });

        // Очистка зависших пользователей
        Object.keys(users).forEach((id) => {
            const user = users[id];
            if (user.timestamp && now - user.timestamp > 3600000) {
                safeDelete(user.input);
                delete users[id];
                deleted++;
            }
        });

        log('INFO', `🧹 Очистка завершена. Удалено: ${deleted}`);
    } catch (e) {
        log('ERROR', `Ошибка очистки: ${e.message}`);
    }
}, 3600000); // каждый час

// ═══════════════════════════════════════
// 🏠 МЕНЮ
// ═══════════════════════════════════════

function mainMenu(ctx) {
    return ctx.reply(
        '🚀 Выбери категорию:',
        Markup.keyboard([
            ['📸 Фото', '🎥 Видео'],
            ['🎵 Аудио', '📊 Статус']
        ]).resize()
    );
}

// ═══════════════════════════════════════
// 🚀 КОМАНДЫ
// ═══════════════════════════════════════

bot.start((ctx) => {
    log('INFO', `Новый пользователь: ${ctx.from.id}`);
    ctx.reply(
        '✨ *Ultimate Converter Bot v2.0*\n\n' +
        '📸 Фото: PNG, JPG, WEBP, BMP, TIFF, сжатие\n' +
        '🎥 Видео: MP4, AVI, MKV, GIF, извлечение аудио\n' +
        '🎵 Аудио: MP3, WAV, FLAC, OGG, AAC, обрезка\n\n' +
        '📩 Отправь файл и выбери действие!',
        { parse_mode: 'Markdown' }
    );
    mainMenu(ctx);
});

bot.hears('📊 Статус', (ctx) => {
    const user = users[ctx.from.id];
    const tempFiles = fs.readdirSync(TEMP_DIR).length;

    let status = '📊 *Статус бота*\n\n';
    status += `👤 Активных сессий: ${Object.keys(users).length}\n`;
    status += `📁 Файлов в temp: ${tempFiles}\n`;

    if (user && user.input) {
        const exists = fs.existsSync(user.input);
        status += `\n✅ Твой файл: ${exists ? 'загружен' : '❌ не найден'}`;
    } else {
        status += '\n📩 Файл не загружен';
    }

    ctx.reply(status, { parse_mode: 'Markdown' });
});

// ═══════════════════════════════════════
// 📂 КАТЕГОРИИ
// ═══════════════════════════════════════

bot.hears('📸 Фото', (ctx) => {
    ctx.reply(
        '📸 *Фото — выбери формат:*',
        {
            parse_mode: 'Markdown',
            ...Markup.keyboard([
                ['➡️ PNG', '➡️ JPG', '➡️ WEBP'],
                ['➡️ BMP', '➡️ TIFF'],
                ['📉 Сжать фото'],
                ['🏠 Главное меню']
            ]).resize()
        }
    );
});

bot.hears('🎥 Видео', (ctx) => {
    ctx.reply(
        '🎥 *Видео — выбери действие:*',
        {
            parse_mode: 'Markdown',
            ...Markup.keyboard([
                ['➡️ MP4', '➡️ AVI', '➡️ MKV'],
                ['➡️ GIF', '📉 Сжать видео'],
                ['🎵 MP3 128k', '🎵 MP3 320k'],
                ['✂️ Вырезать фрагмент'],
                ['🏠 Главное меню']
            ]).resize()
        }
    );
});

bot.hears('🎵 Аудио', (ctx) => {
    ctx.reply(
        '🎵 *Аудио — выбери формат:*',
        {
            parse_mode: 'Markdown',
            ...Markup.keyboard([
                ['➡️ MP3', '➡️ WAV', '➡️ FLAC'],
                ['➡️ OGG', '➡️ AAC', '➡️ M4A'],
                ['✂️ Обрезать аудио'],
                ['🏠 Главное меню']
            ]).resize()
        }
    );
});

bot.hears('🏠 Главное меню', (ctx) => {
    mainMenu(ctx);
});

// ═══════════════════════════════════════
// ✂️ ОБРЕЗКА / ВЫРЕЗКА
// ═══════════════════════════════════════

bot.hears('✂️ Обрезать аудио', (ctx) => {
    const user = users[ctx.from.id];
    if (!user || !user.input) {
        return ctx.reply('❌ Сначала отправь аудиофайл');
    }
    if (!fs.existsSync(user.input)) {
        cleanUser(ctx.from.id);
        return ctx.reply('❌ Файл не найден. Отправь заново');
    }
    user.state = 'cut_audio';
    ctx.reply(
        '✂️ *Обрезка аудио*\n\n' +
        'Введи время начала и конца:\n' +
        '`00:10-00:40`\n' +
        '`1:30-2:15`\n' +
        '`10-40` (секунды)',
        { parse_mode: 'Markdown' }
    );
});

bot.hears('✂️ Вырезать фрагмент', (ctx) => {
    const user = users[ctx.from.id];
    if (!user || !user.input) {
        return ctx.reply('❌ Сначала отправь видео');
    }
    if (!fs.existsSync(user.input)) {
        cleanUser(ctx.from.id);
        return ctx.reply('❌ Файл не найден. Отправь заново');
    }
    user.state = 'cut_video';
    ctx.reply(
        '✂️ *Вырезка фрагмента видео*\n\n' +
        'Введи время начала и конца:\n' +
        '`00:10-00:40`\n' +
        '`1:30-2:15`\n' +
        '`10-40` (секунды)',
        { parse_mode: 'Markdown' }
    );
});

// ═══════════════════════════════════════
// 🎛 КОНВЕРТАЦИЯ
// ═══════════════════════════════════════

const FORMAT_MAP = {
    // Фото
    '➡️ PNG':       { ext: '.png',  args: (i, o) => ['-y', '-i', i, o] },
    '➡️ JPG':       { ext: '.jpg',  args: (i, o) => ['-y', '-i', i, o] },
    '➡️ WEBP':      { ext: '.webp', args: (i, o) => ['-y', '-i', i, o] },
    '➡️ BMP':       { ext: '.bmp',  args: (i, o) => ['-y', '-i', i, o] },
    '➡️ TIFF':      { ext: '.tiff', args: (i, o) => ['-y', '-i', i, o] },
    '📉 Сжать фото': { ext: '.jpg', args: (i, o) => ['-y', '-i', i, '-q:v', '10', o] },

    // Видео
    '➡️ MP4':        { ext: '.mp4', args: (i, o) => ['-y', '-i', i, '-c:v', 'libx264', '-c:a', 'aac', o] },
    '➡️ AVI':        { ext: '.avi', args: (i, o) => ['-y', '-i', i, o] },
    '➡️ MKV':        { ext: '.mkv', args: (i, o) => ['-y', '-i', i, '-c', 'copy', o] },
    '➡️ GIF':        { ext: '.gif', args: (i, o) => ['-y', '-i', i, '-t', '10', '-vf', 'fps=15,scale=480:-1:flags=lanczos', '-loop', '0', o] },
    '📉 Сжать видео': { ext: '.mp4', args: (i, o) => ['-y', '-i', i, '-crf', '28', '-preset', 'fast', '-c:a', 'aac', '-b:a', '96k', o] },

    // Извлечь аудио из видео
    '🎵 MP3 128k': { ext: '.mp3', args: (i, o) => ['-y', '-i', i, '-vn', '-b:a', '128k', o] },
    '🎵 MP3 320k': { ext: '.mp3', args: (i, o) => ['-y', '-i', i, '-vn', '-b:a', '320k', o] },

    // Аудио
    '➡️ MP3':  { ext: '.mp3',  args: (i, o) => ['-y', '-i', i, '-b:a', '192k', o] },
    '➡️ WAV':  { ext: '.wav',  args: (i, o) => ['-y', '-i', i, o] },
    '➡️ FLAC': { ext: '.flac', args: (i, o) => ['-y', '-i', i, o] },
    '➡️ OGG':  { ext: '.ogg',  args: (i, o) => ['-y', '-i', i, '-c:a', 'libvorbis', '-q:a', '5', o] },
    '➡️ AAC':  { ext: '.aac',  args: (i, o) => ['-y', '-i', i, '-c:a', 'aac', '-b:a', '192k', o] },
    '➡️ M4A':  { ext: '.m4a',  args: (i, o) => ['-y', '-i', i, '-c:a', 'aac', '-b:a', '192k', o] },
};

bot.hears(Object.keys(FORMAT_MAP), async (ctx) => {
    const text = ctx.message.text;
    const user = users[ctx.from.id];

    if (!user || !user.input) {
        return ctx.reply('❌ Сначала отправь файл');
    }

    if (!fs.existsSync(user.input)) {
        cleanUser(ctx.from.id);
        return ctx.reply('❌ Файл не найден. Отправь заново');
    }

    const format = FORMAT_MAP[text];
    const output = path.join(TEMP_DIR, `out_${Date.now()}_${ctx.from.id}${format.ext}`);

    const progressMsg = await ctx.reply('⏳ Обработка...\n\n░░░░░░░░░░░░░░░░░░░░ 0%');

    try {
        log('INFO', `[${ctx.from.id}] Конвертация: ${text}`);

        const args = format.args(user.input, output);
        await runFFmpeg(args, ctx, progressMsg);

        // Проверяем что файл создан
        if (!fs.existsSync(output)) {
            throw new Error('Выходной файл не создан');
        }

        const stats = fs.statSync(output);

        // Проверяем размер для Telegram
        if (stats.size > 50 * 1024 * 1024) {
            safeDelete(output);
            return ctx.reply('❌ Результат больше 50 MB — Telegram не позволяет отправить');
        }

        if (stats.size === 0) {
            safeDelete(output);
            throw new Error('Файл пустой');
        }

        // Финальное обновление прогресса
        try {
            await ctx.telegram.editMessageText(
                progressMsg.chat.id,
                progressMsg.message_id,
                null,
                '✅ Готово!\n\n▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓ 100%'
            );
        } catch (e) {}

        // Размер файла
        const sizeMB = (stats.size / (1024 * 1024)).toFixed(2);

        await ctx.replyWithDocument(
            { source: output, filename: `converted${format.ext}` },
            { caption: `✅ Готово! Размер: ${sizeMB} MB` }
        );

        log('INFO', `[${ctx.from.id}] Успешно: ${text} (${sizeMB} MB)`);

    } catch (e) {
        log('ERROR', `[${ctx.from.id}] Ошибка: ${e.message}`);
        ctx.reply(`❌ Ошибка обработки\n\n💡 Возможные причины:\n• Неподдерживаемый формат\n• Повреждённый файл\n• Несовместимая конвертация`);
    } finally {
        // Очистка
        safeDelete(user.input);
        safeDelete(output);
        delete users[ctx.from.id];
    }
});

// ═══════════════════════════════════════
// 📩 ПОЛУЧЕНИЕ ФАЙЛОВ
// ═══════════════════════════════════════

bot.on(['document', 'video', 'audio', 'voice', 'video_note', 'photo', 'sticker'], async (ctx) => {
    try {
        const msg = ctx.message;

        const file =
            msg.document ||
            msg.video ||
            msg.audio ||
            msg.voice ||
            msg.video_note ||
            msg.sticker ||
            msg.photo?.pop();

        if (!file) return;

        if (file.file_size && file.file_size > MAX_SIZE) {
            return ctx.reply('❌ Максимум 20 MB');
        }

        // Очистка предыдущего файла
        if (users[ctx.from.id]?.input) {
            safeDelete(users[ctx.from.id].input);
        }

        const link = await ctx.telegram.getFileLink(file.file_id);

        // Определяем расширение
        let ext = '';
        if (file.file_name) {
            ext = path.extname(file.file_name);
        } else if (file.mime_type) {
            const mimeMap = {
                'image/jpeg': '.jpg',
                'image/png': '.png',
                'image/webp': '.webp',
                'video/mp4': '.mp4',
                'audio/mpeg': '.mp3',
                'audio/ogg': '.ogg',
                'audio/wav': '.wav',
            };
            ext = mimeMap[file.mime_type] || '';
        }

        const inputPath = path.join(TEMP_DIR, `in_${Date.now()}_${ctx.from.id}${ext}`);

        await ctx.reply('📥 Загружаю файл...');
        await downloadFile(link.href, inputPath);

        // Проверяем скачался ли
        if (!fs.existsSync(inputPath)) {
            return ctx.reply('❌ Ошибка загрузки');
        }

        const stats = fs.statSync(inputPath);
        const sizeMB = (stats.size / (1024 * 1024)).toFixed(2);

        users[ctx.from.id] = {
            input: inputPath,
            state: 'ready',
            timestamp: Date.now()
        };

        log('INFO', `[${ctx.from.id}] Файл загружен: ${sizeMB} MB`);

        ctx.reply(
            `✅ Файл загружен (${sizeMB} MB)\n\n👇 Выбери действие из меню`
        );

    } catch (e) {
        log('ERROR', `Загрузка: ${e.message}`);
        ctx.reply('❌ Ошибка загрузки файла');
    }
});

// ═══════════════════════════════════════
// 🔢 ОБРАБОТКА ТЕКСТА (время обрезки)
// ═══════════════════════════════════════

bot.on('text', async (ctx) => {
    const user = users[ctx.from.id];
    const text = ctx.message.text;

    if (!user) return;

    // ✂️ Обрезка аудио
    if (user.state === 'cut_audio') {
        const match = text.match(
            /^(\d{1,2}:\d{2}(?::\d{2})?|\d+)\s*[-–]\s*(\d{1,2}:\d{2}(?::\d{2})?|\d+)$/
        );

        if (!match) {
            return ctx.reply('❌ Формат: `00:10-00:40` или `10-40`', {
                parse_mode: 'Markdown'
            });
        }

        const s = parseTime(match[1]);
        const e = parseTime(match[2]);

        if (s === null || e === null || e <= s) {
            return ctx.reply('❌ Неверное время. Конец должен быть больше начала');
        }

        if (!fs.existsSync(user.input)) {
            cleanUser(ctx.from.id);
            return ctx.reply('❌ Файл не найден. Отправь заново');
        }

        const output = path.join(TEMP_DIR, `cut_${Date.now()}_${ctx.from.id}.mp3`);
        const progressMsg = await ctx.reply('✂️ Обрезаю...\n\n░░░░░░░░░░░░░░░░░░░░ 0%');

        try {
            await runFFmpeg(
                ['-y', '-ss', String(s), '-i', user.input, '-t', String(e - s), '-c', 'copy', output],
                ctx,
                progressMsg
            );

            if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
                // Повтор с перекодировкой
                await runFFmpeg(
                    ['-y', '-ss', String(s), '-i', user.input, '-t', String(e - s), '-b:a', '192k', output],
                    ctx,
                    progressMsg
                );
            }

            const sizeMB = (fs.statSync(output).size / (1024 * 1024)).toFixed(2);

            try {
                await ctx.telegram.editMessageText(
                    progressMsg.chat.id,
                    progressMsg.message_id,
                    null,
                    '✅ Готово!\n\n▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓ 100%'
                );
            } catch (e) {}

            await ctx.replyWithDocument(
                { source: output, filename: `cut_${match[1]}-${match[2]}.mp3` },
                { caption: `✅ Обрезано: ${match[1]} — ${match[2]} (${sizeMB} MB)` }
            );

            log('INFO', `[${ctx.from.id}] Обрезка аудио: ${match[1]}-${match[2]}`);

        } catch (err) {
            log('ERROR', `Обрезка: ${err.message}`);
            ctx.reply('❌ Ошибка обрезки');
        } finally {
            safeDelete(user.input);
            safeDelete(output);
            delete users[ctx.from.id];
        }

        return;
    }

    // ✂️ Вырезка видео
    if (user.state === 'cut_video') {
        const match = text.match(
            /^(\d{1,2}:\d{2}(?::\d{2})?|\d+)\s*[-–]\s*(\d{1,2}:\d{2}(?::\d{2})?|\d+)$/
        );

        if (!match) {
            return ctx.reply('❌ Формат: `00:10-00:40` или `10-40`', {
                parse_mode: 'Markdown'
            });
        }

        const s = parseTime(match[1]);
        const e = parseTime(match[2]);

        if (s === null || e === null || e <= s) {
            return ctx.reply('❌ Неверное время');
        }

        if (!fs.existsSync(user.input)) {
            cleanUser(ctx.from.id);
            return ctx.reply('❌ Файл не найден. Отправь заново');
        }

        const output = path.join(TEMP_DIR, `cut_${Date.now()}_${ctx.from.id}.mp4`);
        const progressMsg = await ctx.reply('✂️ Вырезаю...\n\n░░░░░░░░░░░░░░░░░░░░ 0%');

        try {
            await runFFmpeg(
                ['-y', '-ss', String(s), '-i', user.input, '-t', String(e - s), '-c', 'copy', output],
                ctx,
                progressMsg
            );

            if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
                await runFFmpeg(
                    ['-y', '-ss', String(s), '-i', user.input, '-t', String(e - s),
                     '-c:v', 'libx264', '-c:a', 'aac', output],
                    ctx,
                    progressMsg
                );
            }

            const sizeMB = (fs.statSync(output).size / (1024 * 1024)).toFixed(2);

            try {
                await ctx.telegram.editMessageText(
                    progressMsg.chat.id,
                    progressMsg.message_id,
                    null,
                    '✅ Готово!\n\n▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓ 100%'
                );
            } catch (e) {}

            await ctx.replyWithDocument(
                { source: output, filename: `fragment_${match[1]}-${match[2]}.mp4` },
                { caption: `✅ Фрагмент: ${match[1]} — ${match[2]} (${sizeMB} MB)` }
            );

            log('INFO', `[${ctx.from.id}] Вырезка видео: ${match[1]}-${match[2]}`);

        } catch (err) {
            log('ERROR', `Вырезка: ${err.message}`);
            ctx.reply('❌ Ошибка вырезки');
        } finally {
            safeDelete(user.input);
            safeDelete(output);
            delete users[ctx.from.id];
        }
    }
});

// ═══════════════════════════════════════
// 🚀 ЗАПУСК
// ═══════════════════════════════════════

bot.catch((err, ctx) => {
    log('ERROR', `Глобальная ошибка: ${err.message}`);
    ctx.reply('❌ Произошла ошибка. Попробуй ещё раз');
});

bot.launch().then(() => {
    log('INFO', '🔥 Ultimate Converter Bot v2.0 запущен!');
});

process.once('SIGINT', () => {
    log('INFO', 'Бот остановлен (SIGINT)');
    bot.stop('SIGINT');
});

process.once('SIGTERM', () => {
    log('INFO', 'Бот остановлен (SIGTERM)');
    bot.stop('SIGTERM');
});