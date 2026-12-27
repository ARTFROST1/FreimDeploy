-- §6.17: хелпер `fd-restore-apply` отвечает четырьмя числами
-- ({"ok":true,"files":N,"bytes":N,"created":N,"overwritten":N}), а панель
-- сохраняла только первые два — расхождение ПЛАНА (dry-run обещал «создано N»)
-- с ФАКТОМ (хелпер перезаписал N живых файлов) увидеть постфактум было нечем.
-- Именно эта пара и разоблачает непривилегированный подсчёт `existing`
-- в dry-run: план говорит «создано», факт — «перезаписано».
--
-- Nullable без DEFAULT: у строк, написанных до этой миграции, чисел нет и
-- выдумывать их нельзя — `null` значит «прогон старше колонки», а не «ноль».
ALTER TABLE restore_runs ADD COLUMN files_created INTEGER;
--> statement-breakpoint
ALTER TABLE restore_runs ADD COLUMN files_overwritten INTEGER;
