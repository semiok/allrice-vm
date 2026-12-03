alter table allrice_brand_media_topics
  alter column source_run_id drop not null,
  add column publication_platform text,
  add constraint allrice_brand_media_topic_source_check check (
    (source_run_id is not null and publication_platform is null)
    or (source_run_id is null and publication_platform is not null
      and publication_platform in ('wechat', 'xiaohongshu'))
  );
