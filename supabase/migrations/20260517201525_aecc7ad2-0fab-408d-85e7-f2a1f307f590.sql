
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('audio-uploads', 'audio-uploads', true, 104857600, array['audio/mpeg','audio/wav','audio/x-wav','audio/mp4','audio/aac','audio/ogg','audio/flac','audio/webm'])
on conflict (id) do nothing;

create policy "Public read audio-uploads"
on storage.objects for select
using (bucket_id = 'audio-uploads');

create policy "Public upload audio-uploads"
on storage.objects for insert
with check (bucket_id = 'audio-uploads');
