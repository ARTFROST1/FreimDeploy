-- §6.17: `restore_drills` опознавала цель ОДНОЙ свободной строкой `target`, и
-- конвенция была «'platform' для локального сервера, иначе serverId». Два
-- сервера с `is_local = 1` делят метку `platform`: дрилл одного читается как
-- подтверждение восстановимости другого, и слой, который не восстанавливали
-- никогда, показывается зелёным. Это ровно тот класс, что уже стрелял в
-- BKP-F2 (здоровый platform прикрывал мёртвый sites).
--
-- Колонки nullable без DEFAULT: строкам, написанным до миграции, значения
-- ВЫВОДЯТСЯ ниже — но только там, где вывод однозначен.
ALTER TABLE restore_drills ADD COLUMN server_id TEXT;
--> statement-breakpoint
ALTER TABLE restore_drills ADD COLUMN instance TEXT;
--> statement-breakpoint
-- Слой выводится из конвенции целиком и без догадок.
UPDATE restore_drills
SET instance = CASE WHEN target = 'platform' THEN 'platform' ELSE 'sites' END;
--> statement-breakpoint
-- Для слоя sites метка И БЫЛА serverId — переносим дословно.
UPDATE restore_drills SET server_id = target WHERE target <> 'platform';
--> statement-breakpoint
-- Для слоя platform сервер известен ТОЛЬКО когда локальный сервер один: это и
-- есть та самая неоднозначность, ради которой колонка заводится. При двух и
-- более локальных серверах строка остаётся с `server_id IS NULL` — «неизвестно
-- чей», а не приписанной первому попавшемуся. Читатели такие строки видят
-- через легаси-ветку по `target`.
UPDATE restore_drills
SET server_id = (SELECT id FROM servers WHERE is_local = 1)
WHERE target = 'platform'
  AND (SELECT COUNT(*) FROM servers WHERE is_local = 1) = 1;
