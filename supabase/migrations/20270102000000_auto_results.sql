-- Отдельное согласие на публикацию для каждого розыгрыша. Существующие остаются ручными.
alter table giveaways add column auto_results_by bigint;
alter table draws add column auto_publish_pending boolean not null default false;
