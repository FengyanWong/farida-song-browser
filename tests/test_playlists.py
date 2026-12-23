from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime
from threading import Barrier

import pytest

from fastapi.testclient import TestClient

from farida.app import create_app
from farida.backup import export_backup, restore_backup
from farida.db import Database, PlaylistConflict


def test_playlists_preserve_order_deduplicate_and_survive_restart(db, source, video):
    db.save_video(source, video, [])
    ids = [item['id'] for item in db.clips()['items']]
    result = db.save_playlist('  晚安歌单  ', [ids[1], ids[0], ids[1]])
    assert result['name'] == '晚安歌单'
    assert [item['id'] for item in result['items']] == [ids[1], ids[0]]
    restored = Database(db.path)
    restored.initialize()
    assert restored.playlist(result['id']) == result
    assert restored.playlists()[0]['count'] == 2
    restored.save_playlist('我的歌单', [ids[0]], result['id'])
    assert [item['id'] for item in restored.playlist(result['id'])['items']] == [ids[0]]
    restored.delete_playlist(result['id'])
    assert restored.playlists() == []
    assert restored.clips()['total'] == 2


def test_playlist_changes_are_atomic_and_require_local_token(settings, video):
    app = create_app(settings, scan_on_start=False)
    with TestClient(app) as client:
        db = app.state.db
        db.save_video(db.source(1), video, [])
        ids = [item['id'] for item in db.clips()['items']]
        assert client.post('/api/playlists', json={'name': 'Test'}).status_code == 403
        client.headers['X-Farida-Token'] = client.get('/api/session').json()['token']
        response = client.post('/api/playlists', json={'name': '原名称', 'clip_ids': ids})
        assert response.status_code == 201
        playlist = response.json()
        url = '/api/playlists/' + str(playlist['id'])
        assert client.patch(url, json={'name': '不应保存', 'clip_ids': [ids[0], 'missing']}).status_code == 400
        assert client.get(url).json() == playlist
        assert client.post('/api/playlists', json={'name': '   '}).status_code == 400
        assert client.delete(url, headers={'Origin': 'https://evil.example'}).status_code == 403
        assert client.delete(url).status_code == 200
        assert client.get(url).status_code == 404


def test_empty_playlist_patch_preserves_chooser_order_and_another_editors_revision(settings):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        first = client.post("/api/playlists", json={"name": "晚安"}).json()
        other = client.post("/api/playlists", json={"name": "早安"}).json()
        # Give the edited playlist an unambiguously older timestamp, even on a coarse system clock.
        client.app.state.db.execute("UPDATE playlists SET updated_at=? WHERE id=?",
                                    ("2000-01-01T00:00:00+00:00", first["id"]))
        url = f"/api/playlists/{first['id']}"
        opened = client.get(url).json()
        headers = {"X-Farida-Playlist-Revision": opened["revision"]}
        chooser = client.get("/api/playlists").json()["items"]
        assert [row["id"] for row in chooser] == [other["id"], first["id"]]

        receipt = client.patch(url + "?summary=true", json={}, headers=headers)
        assert receipt.json() == {"id": first["id"], "revision": opened["revision"]}
        assert client.patch(url, json={}).json() == opened
        assert client.get("/api/playlists").json()["items"] == chooser
        renamed = client.patch(url, json={"name": "新的名字"}, headers=headers)
        assert renamed.status_code == 200 and renamed.json()["name"] == "新的名字"
        assert client.patch(url, json={}, headers=headers).status_code == 409
        assert client.delete(url).status_code == 200
        for target in (url, url + "?summary=true"):
            assert client.patch(target, json={}).status_code == 404
            assert client.patch(target, json={}, headers=headers).status_code == 409


def test_restored_playlist_chooser_orders_by_instant_and_preserves_timestamps(settings):
    stamps = {
        1: '2026-10-22T06:00:00.1234020001-05:00',
        2: '2026-10-22T11:00:00.123402000Z',
        3: '2026-10-22T09:30:00.123402-01:30',
        4: '2026-10-22T14:00:00.123401+03:00',
        5: 'unknown', 6: '2027-01-01T00:00:00',
    }
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        client.headers['X-Farida-Token'] = client.get('/api/session').json()['token']
        db = client.app.state.db
        for playlist_id, stamp in stamps.items():
            db.execute('INSERT INTO playlists(id,name,created_at,updated_at) VALUES(?,?,?,?)',
                       (playlist_id, f'歌单 {playlist_id}', '2020-01-01T00:00:00Z', stamp))
        revision = client.get('/api/playlists/1').json()['revision']
        snapshot = client.get('/api/backup').json()
        assert client.post('/api/restore', json=snapshot).status_code == 200

        items = client.get('/api/playlists').json()['items']
        # IDs 3 and 2 denote equal instants. ID 1 is a tenth of a nanosecond newer.
        # Both unrecognized timestamps sort last, also in descending ID order.
        assert [row['id'] for row in items] == [1, 3, 2, 4, 6, 5]
        assert all(row['name'] == f"歌单 {row['id']}" and row['created_at'] == '2020-01-01T00:00:00Z'
                   and row['count'] == 0 for row in items)
        assert {row['id']: row['updated_at'] for row in items} == stamps
        headers = {'X-Farida-Playlist-Revision': revision}
        assert client.patch('/api/playlists/1', headers=headers, json={}).json()['revision'] == revision


def test_conditional_playlist_requests_preserve_newer_and_deleted_versions(settings, video, monkeypatch):
    # All writes happen within the very same clock tick, including a delete and recreation.
    fixed = datetime.fromisoformat('2026-01-02T03:04:05+00:00')
    class FrozenClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return fixed
    monkeypatch.setattr('farida.db.datetime', FrozenClock)
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        db.save_video(db.source(1), video, [])
        ids = [part['id'] for part in db.clips()['items']]
        client.headers['X-Farida-Token'] = client.get('/api/session').json()['token']
        original = client.post('/api/playlists', json={'name': '晚安', 'clip_ids': ids}).json()
        assert original['revision'].isascii() and 0 < original['id'] < 2**53
        url = '/api/playlists/' + str(original['id'])
        first = client.get(url).json()
        second = client.get(url).json()
        assert first == second == original
        header = 'X-Farida-Playlist-Revision'
        a = client.patch(url, json={'clip_ids': ids[::-1]}, headers={header: first['revision']})
        assert a.status_code == 200 and a.json()['updated_at'] == original['updated_at']
        next_revision = a.json()['revision']
        assert next_revision != first['revision'] and client.get(url).json() == a.json()
        for stale in [client.patch(url, json={'name': '过时'}, headers={header: second['revision']}),
                      client.delete(url, headers={header: second['revision']}),
                      client.patch(url, json={'name': '空版本'}, headers={header: ''})]:
            assert stale.status_code == 409 and stale.headers['X-Farida-Error'] == 'playlist_conflict'
            assert '歌单' in stale.json()['detail']
        assert client.get(url).json() == a.json()
        # Optional headers leave old clients free to make normal unconditional changes.
        renamed = client.patch(url, json={'name': '新歌单'}).json()
        assert renamed['revision'] != next_revision and [item['id'] for item in renamed['items']] == ids[::-1]
        assert client.delete(url, headers={header: renamed['revision']}).status_code == 200
        assert client.get(url).status_code == 404 and client.delete(url).status_code == 404
        for absent in [client.patch(url, json={'name': '复活'}, headers={header: next_revision}),
                       client.delete(url, headers={header: next_revision})]:
            assert absent.status_code == 409 and absent.headers['X-Farida-Error'] == 'playlist_conflict'
        replacement = client.post('/api/playlists', json={'name': '晚安', 'clip_ids': ids}).json()
        assert replacement['id'] != first['id'] and replacement['revision'] != first['revision']
        assert client.delete(url, headers={header: first['revision']}).status_code == 409
        assert client.get('/api/playlists/' + str(replacement['id'])).json() == replacement


@pytest.mark.parametrize("same_playlist", [True, False])
def test_conditional_writers_guard_only_their_playlist(db, source, video, same_playlist):
    db.save_video(source, video, [])
    ids = [part['id'] for part in db.clips()['items']]
    first = db.save_playlist('甲', ids)
    second = first if same_playlist else db.save_playlist('乙', ids)
    barrier = Barrier(2)

    def edit(request):
        playlist, name, ordering = request
        writer = Database(db.path)
        barrier.wait(timeout=5)
        try:
            return writer.save_playlist(name, ordering, playlist['id'], expected_revision=playlist['revision'])
        except PlaylistConflict:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(edit, [(first, '编辑甲', ids[::-1]), (second, '编辑乙', ids[:1])]))
    winners = [result for result in results if result is not None]
    assert len(winners) == (1 if same_playlist else 2)
    for winner in winners:
        assert db.playlist(winner['id']) == winner


def test_playlist_detail_and_write_response_are_coherent_under_concurrent_edits(db, source, video, monkeypatch):
    db.save_video(source, video, [])
    ids = [part['id'] for part in db.clips()['items']]
    original = db.save_playlist('读之前', ids)
    other = Database(db.path)
    connect = db.connect

    @contextmanager
    def update_between_reads():
        with connect() as con:
            def trace(sql):
                if 'JOIN playlist_items pi' in sql:
                    other.save_playlist('读期间', ids[::-1], original['id'])
            con.set_trace_callback(trace)
            yield con
    monkeypatch.setattr(db, 'connect', update_between_reads)
    assert db.playlist(original['id']) == original
    during = other.playlist(original['id'])
    assert during['name'] == '读期间' and [i['id'] for i in during['items']] == ids[::-1]

    @contextmanager
    def update_after_commit():
        with connect() as con:
            yield con
        other.save_playlist('下一次提交', ids[::-1], original['id'])
    monkeypatch.setattr(db, 'connect', update_after_commit)
    saved = db.save_playlist('当前提交', ids[:1], original['id'], expected_revision=during['revision'])
    assert saved['name'] == '当前提交' and [i['id'] for i in saved['items']] == ids[:1]
    assert saved['revision'] != other.playlist(original['id'])['revision']


def test_stale_playlist_draft_cannot_save_a_part_missing_its_annotation(db, source, video):
    db.save_video(source, video, [])
    first, second = video['bvid'] + ':100', video['bvid'] + ':200'
    saved = db.save_playlist('晚安', [first])
    backup = export_backup(db)
    tables = backup['tables']
    tables['annotations'] = [row for row in tables['annotations'] if row['clip_id'] != second]
    restore_backup(db, backup)

    with pytest.raises(ValueError):
        db.save_playlist('改名', [second, first], saved['id'], expected_revision=saved['revision'], summary=True)
    with pytest.raises(ValueError):
        db.save_playlist('新歌单', [first, second])
    assert db.playlist(saved['id']) == saved and len(db.playlists()) == 1
    restore_backup(db, export_backup(db))
    db.save_video(source, video, [])
    updated = db.save_playlist('改名', [second, first], saved['id'], expected_revision=saved['revision'])
    assert [item['id'] for item in updated['items']] == [second, first]


def test_playlist_revision_matches_display_order_for_tied_positions(db, source, video):
    db.save_video(source, video, [])
    ids = sorted(part['id'] for part in db.clips()['items'])
    original = db.save_playlist('旧歌单', ids[::-1])
    db.execute('UPDATE playlist_items SET position=0 WHERE playlist_id=?', (original['id'],))
    opened = db.playlist(original['id'])
    assert [item['id'] for item in opened['items']] == ids
    with pytest.raises(PlaylistConflict):
        db.delete_playlist(original['id'], expected_revision=original['revision'])
    renamed = db.save_playlist('改名', playlist_id=opened['id'], expected_revision=opened['revision'], summary=True)
    assert renamed['revision'] == db.playlist(opened['id'])['revision']


def test_playlist_revision_checks_saved_backup_state_and_legacy_ids(db, source, video, monkeypatch):
    db.save_video(source, video, [])
    ids = [part['id'] for part in db.clips()['items']]
    stamp = '2024-01-01T12:00:00+00:00'
    db.execute('INSERT INTO playlists VALUES(1,?,?,?)', ('旧歌单', stamp, stamp))
    legacy = db.playlist(1)
    snapshot = export_backup(db)
    updated = db.save_playlist('我的歌单', ids, 1, expected_revision=legacy['revision'])
    restore_backup(db, snapshot)
    assert db.playlist(1) == legacy
    with pytest.raises(PlaylistConflict):
        db.delete_playlist(1, expected_revision=updated['revision'])
    # Restored playlists can keep sequential legacy IDs; collisions on new creation retry safely.
    candidates = iter([0, 2**53 - 2])
    monkeypatch.setattr('farida.db.secrets.randbelow', lambda _: next(candidates))
    new = db.save_playlist('新歌单')
    assert new['id'] == 2**53 - 1 and db.playlist(1) == legacy
    db.save_playlist('恢复后继续编辑', ids, 1, expected_revision=legacy['revision'])


def test_play_all_includes_every_page_and_respects_filters(settings, video):
    app = create_app(settings, scan_on_start=False)
    with TestClient(app) as client:
        db = app.state.db
        for index in range(51):
            item = deepcopy(video)
            item['bvid'] = f'BV{index:010d}'
            db.save_video(db.source(1), item, [])
        first = client.get('/api/clips?page_size=40').json()
        all_items = client.get('/api/play-queue').json()['items']
        assert len(first['items']) == 40 and len(all_items) == 102
        assert len({item['id'] for item in all_items}) == 102
        assert [item['id'] for item in first['items']] == [item['id'] for item in all_items[:40]]
        db.bookmark(all_items[-1]['id'], True)
        assert client.get('/api/play-queue?bookmarked=true').json()['items'] == [all_items[-1]]
        assert len(client.get('/api/play-queue?q=夜に').json()['items']) == 51
        assert client.get('/api/play-queue?after=2025-01-01&before=2020-01-01').status_code == 400
        assert client.get('/api/play-queue?sort=bad').status_code == 422


def test_unavailable_parts_stay_in_saved_playlist(db, source, video):
    db.save_video(source, video, [])
    second = video['bvid'] + ':200'
    playlist = db.save_playlist('多 P 歌单', [second])
    db.execute('UPDATE parts SET active=0 WHERE id=?', (second,))
    item = db.playlist(playlist['id'])['items'][0]
    assert item['id'] == second and item['part_number'] == 2 and item['playback_url'] is None


def test_resolve_pasted_links_locally_without_changing_playlists(settings, video):
    app = create_app(settings, scan_on_start=False)
    with TestClient(app) as client:
        db = app.state.db
        db.save_video(db.source(1), video, [])
        bvid = video['bvid']
        endpoint = '/api/playlists/resolve-links'
        link = f'https://www.bilibili.com/video/{bvid}/'
        posted = {'links': [link + '?p=2&share_source=copy', bvid, link, link + '?p=0002',
                            link + '?p=3', link + '?p=1&p=2', 'https://b23.tv/unknown', 'BV0000000001']}
        assert client.post(endpoint, json=posted).status_code == 403
        client.headers['X-Farida-Token'] = client.get('/api/session').json()['token']
        response = client.post(endpoint, json=posted)
        assert response.status_code == 200
        result = response.json()
        items = result.pop('items')
        assert result == {'invalid': 2, 'duplicates': 2, 'missing': 2, 'unavailable': 0}
        assert [item['id'] for item in items] == [bvid + ':200', bvid + ':100']
        assert items == db.saved_queue([bvid + ':200', bvid + ':100'], compact=True)
        assert items[0]['raw_part_title'] == video['pages'][1]['part']
        assert items[0]['playback_url'] == link + '?p=2'
        separated = {'links': ['【歌单 https://example.com/list】', link + '?p=2', '【现场】', link],
                     'break_before': [1]}
        imported = client.post(endpoint, json=separated).json()
        assert imported['invalid'] == 1
        assert imported['items'] == items
        caption = '【' + '🎵' * 2046 + '】'
        shared = (link + '?p=2&from=').ljust(2048, 'x')
        split = client.post(endpoint, json={'links': [caption, shared, bvid]}).json()
        assert split['items'] == items and split['invalid'] == 0
        assert client.post(endpoint, json={'links': [caption + ' ' + shared]}).status_code == 422
        assert db.playlists() == []
        assert db.listening_history() == []
        assert client.post(endpoint, json={'links': []}).status_code == 422
        assert client.post(endpoint, json={'links': ['x'*2049]}).status_code == 422
        assert client.post(endpoint, json={'links': [bvid]*20000}).json()['duplicates'] == 19999
        assert client.post(endpoint, json={'links': [bvid]*20001}).status_code == 422


def test_playlist_import_recognizes_bilibili_share_captions(db, source, video):
    db.save_video(source, video, [])
    bvid = video['bvid']
    url = f'https://www.bilibili.com/video/{bvid}/'
    mobile = url.replace('www.', 'm.')
    links = [
        f'【【法里达】歌曲分享】 {mobile}?p=2&share_source=copy',
        '【歌曲分享-哔哩哔哩】', f'HTTPS://WWW.BILIBILI.COM/video/{bvid}/',  # Separate lines
        f'【歌曲分享】\n{mobile}?p=2',              # API clients may send a whole copied entry
        'Unrelated invalid row', url + '?p=1',     # Remains an invalid row and a duplicate
        '【待检查】', 'invalid',                    # Neither line is a valid entry
        f'【歌曲分享】 {url} {mobile}?p=2',          # Multiple links in one line
        f'【歌曲分享】 https://bilibili.com.evil.example/video/{bvid}',
        '【歌曲分享】 https://b23.tv/test',
        f'【https://other.example/clip】 {url}',
        '【缺少下一行】',
    ]
    result = db.resolve_playlist_links(links)
    items = result.pop('items')
    assert [item['id'] for item in items] == [bvid + ':200', bvid + ':100']
    assert result == {'invalid': 8, 'duplicates': 2, 'missing': 0, 'unavailable': 0}
    complete_share = f'【歌曲分享】 {url}?p=2#【现场】'
    assert db.resolve_playlist_links([complete_share, url]) == db.resolve_playlist_links([url + '?p=2', url])
    rich_text_share = f'【歌曲分享】\u202f{mobile}?p=2'
    assert db.resolve_playlist_links([rich_text_share, url + '?p=2']) == db.resolve_playlist_links([url + '?p=2'] * 2)


def test_playlist_import_skips_joined_video_links_and_keeps_the_next_line(db, source, video):
    db.save_video(source, video, [])
    url = f'https://www.bilibili.com/video/{video["bvid"]}/'
    following = url + '?p=2'
    for second in (following, 'https://b23.tv/abc', 'B23.TV/abc'):
        result = db.resolve_playlist_links([url + '?from=copy，' + second, url + '#details,' + second, following])
        assert result == {**db.resolve_playlist_links([following]), 'invalid': 2}


def test_playlist_import_counts_a_split_share_with_conflicting_parts_once(db, source, video):
    db.save_video(source, video, [])
    bvid = video['bvid']
    url = f'https://www.bilibili.com/video/{bvid}/'
    caption = '【歌曲分享】'
    invalid = url + '?p=1&p=2'
    following = url + '?p=2'
    split = db.resolve_playlist_links([caption, invalid, following])
    assert split == db.resolve_playlist_links([caption + '\n' + invalid, following])
    assert split['invalid'] == 1
    assert [item['id'] for item in split['items']] == [bvid + ':200']
    escaped = db.resolve_playlist_links([caption, url + '?from=copy&amp;p=2', url + '?p=1&amp;p=2'])
    assert escaped == split
    repeated = db.resolve_playlist_links([caption, url + '?p=2&amp;p=0002', following])
    assert repeated['items'] == split['items']
    assert repeated['invalid'] == 0 and repeated['duplicates'] == 1


@pytest.mark.parametrize('caption,shared_url', [
    ('【歌曲分享】', 'https://b23.tv/example'),
    ('【另一个链接 https://example.com/song】', '{video_url}?p=2'),
], ids=['unsupported-short-link', 'ambiguous-caption'])
def test_invalid_split_share_keeps_the_following_recording(db, source, video, caption, shared_url):
    db.save_video(source, video, [])
    bvid = video['bvid']
    video_url = f'https://www.bilibili.com/video/{bvid}/'
    shared = shared_url.format(video_url=video_url)
    following = video_url + '?p=1'
    combined = db.resolve_playlist_links([caption + '\n' + shared, following])
    assert combined['invalid'] == 1
    assert [item['id'] for item in combined['items']] == [bvid + ':100']
    assert db.resolve_playlist_links([caption, shared, following]) == combined


@pytest.mark.parametrize("old_index,columns", [
    ("parts_video", "video_bvid"),
    ("parts_video_part", "video_bvid,part_number"),
])
def test_existing_catalog_upgrades_the_video_parts_index(db, old_index, columns):
    with db.connect() as con:
        con.execute("DROP INDEX parts_video_part_active")
        con.execute(f"CREATE INDEX {old_index} ON parts({columns})")
    db.initialize()
    with db.connect() as con:
        names = [row["name"] for row in con.execute("PRAGMA index_info(parts_video_part_active)")]
        assert names == ["video_bvid", "part_number", "active"]
        assert not con.execute(f"PRAGMA index_info({old_index})").fetchall()


def test_pasted_part_uses_active_replacement_and_skips_unavailable(db, source, video):
    db.save_video(source, video, [])
    updated = deepcopy(video)
    updated['pages'][0]['cid'] = 333
    db.save_video(source, updated, [])
    bvid = video['bvid']
    url = f'https://m.bilibili.com/video/{bvid}/?p=2'
    db.execute('UPDATE parts SET active=0 WHERE id=?', (bvid + ':200',))
    result = db.resolve_playlist_links([url, bvid])
    assert [item['id'] for item in result['items']] == [bvid + ':333']
    assert result['unavailable'] == 1 and result['missing'] == 0
    db.execute('UPDATE videos SET availability_status=? WHERE bvid=?', ('unavailable', bvid))
    assert db.resolve_playlist_links([bvid, url]) == {
        'items': [], 'invalid': 0, 'duplicates': 0, 'missing': 0, 'unavailable': 2}


def test_copy_and_paste_skip_ambiguous_parts_and_keep_other_recordings(db, source, video):
    db.save_video(source, video, [])
    bvid = video['bvid']
    for cid in (333, 444):
        updated = deepcopy(video)
        updated['pages'][0]['cid'] = cid
        db.save_video(source, updated, [])
    url = f'https://www.bilibili.com/video/{bvid}/'
    # Archived versions can share a part number with their active replacement.
    current, other = bvid + ':444', bvid + ':200'
    assert db.playlist_copy_links([current]) == {'links': [url + '?p=1'], 'skipped': 0}
    db.execute('UPDATE parts SET active=1 WHERE id=?', (bvid + ':333',))
    # Even a single copied recording cannot be identified by this link anymore.
    assert db.playlist_copy_links([current]) == {'links': [], 'skipped': 1}
    db.execute('UPDATE parts SET active=1 WHERE video_bvid=?', (bvid,))
    copied = db.playlist_copy_links([other, current, bvid + ':100', bvid + ':333', other])
    assert copied == {'links': [url + '?p=2'] * 2, 'skipped': 3}
    result = db.resolve_playlist_links([bvid, url + '?p=3', url + '?p=2', bvid])
    assert [item['id'] for item in result.pop('items')] == [bvid + ':200']
    assert result == {'invalid': 0, 'duplicates': 1, 'missing': 1, 'unavailable': 1}


def test_playlist_links_do_not_guess_when_a_restored_part_lacks_an_annotation(db, source, video):
    db.save_video(source, video, [])
    bvid = video["bvid"]
    first, second = bvid + ":100", bvid + ":200"
    backup = export_backup(db)
    tables = backup["tables"]
    tables["annotations"] = [row for row in tables["annotations"] if row["clip_id"] != second]
    hidden = next(part for part in tables["parts"] if part["id"] == second)
    hidden["part_number"] = 1
    restore_backup(db, backup)

    assert db.playlist_copy_links([first]) == {"links": [], "skipped": 1}
    assert db.resolve_playlist_links([bvid]) == {
        "items": [], "invalid": 0, "duplicates": 0, "missing": 0, "unavailable": 1}
    hidden["part_number"] = 2
    restore_backup(db, backup)
    url = f"https://www.bilibili.com/video/{bvid}/?p="
    assert db.playlist_copy_links([first, second]) == {"links": [url + "1"], "skipped": 1}
    assert [item["id"] for item in db.resolve_playlist_links([bvid, url + "2"])["items"]] == [first]

    db.save_video(source, video, [])
    copied = db.playlist_copy_links([second, first])
    assert copied["skipped"] == 0
    assert [item["id"] for item in db.resolve_playlist_links(copied["links"])["items"]] == [second, first]


def test_summary_playlist_saves_return_matching_revisions_without_reading_clip_details(settings, video, monkeypatch):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        db.save_video(db.source(1), video, [])
        ids = [item["id"] for item in db.clips()["items"]]
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        # Summary writes must not construct the full playlist response inside the transaction.
        with monkeypatch.context() as patch:
            def unexpected(*args):
                pytest.fail("summary save fetched full song metadata")
            patch.setattr(Database, "_read_playlist", unexpected)
            created = client.post("/api/playlists?summary=true", json={"name": "排序", "clip_ids": [*ids, ids[0]]})
            assert created.status_code == 201
            receipt = created.json()
            assert set(receipt) == {"id", "revision"}
            target = "/api/playlists/" + str(receipt["id"])
            headers = {"X-Farida-Playlist-Revision": receipt["revision"]}
            assert client.patch(target+"?summary=true", headers=headers, json={}).json() == receipt
            renamed = client.patch(target+"?summary=true", headers=headers, json={"name": "改名"}).json()
            assert set(renamed) == {"id", "revision"} and renamed["revision"] != receipt["revision"]
            assert client.patch(target+"?summary=true", headers=headers, json={}).status_code == 409
            assert client.patch(target+"?summary=true", headers=headers, json={"clip_ids": []}).status_code == 409
        full = client.get(target).json()
        assert full["name"] == "改名" and full["revision"] == renamed["revision"]
        assert [item["id"] for item in full["items"]] == ids
        reordered = client.patch(target+"?summary=true", json={"clip_ids": ids[::-1]}).json()
        assert reordered["revision"] == client.get(target).json()["revision"]
        assert [item["id"] for item in client.get(target).json()["items"]] == ids[::-1]


def test_copy_links_resolves_current_parts_in_draft_order(settings, video):
    opened = []
    app = create_app(settings, scan_on_start=False, browser_opener=lambda url: opened.append(url) or True)
    with TestClient(app) as client:
        db = app.state.db
        bvid = video["bvid"]
        video["pages"].append({"cid": 300, "page": 3, "part": "第三首", "duration": 60})
        db.save_video(db.source(1), video, [])
        clip_id = lambda cid: f"{bvid}:{cid}"
        url = lambda page: f"https://www.bilibili.com/video/{bvid}/?p={page}"
        draft = [clip_id(300), clip_id(100), "missing", clip_id(200)]
        endpoint = "/api/playlists/copy-links"
        assert client.post(endpoint, json={"clip_ids": draft}).status_code == 403
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]

        def copy(ids):
            response = client.post(endpoint, json={"clip_ids": ids})
            assert response.status_code == 200
            assert response.headers["content-type"] == "application/json"
            return response.json()

        assert copy(draft) == {"links": [url(3), url(1), url(2)], "skipped": 1}
        assert copy(draft * 5000) == {"links": [url(3), url(1), url(2)] * 5000, "skipped": 5000}
        first, second, _ = video["pages"]
        video["pages"] = [{**second, "page": 1}, {**first, "page": 2, "cid": 400}, {**first, "page": 3}]
        db.save_video(db.source(1), video, [])
        assert copy(draft) == {"links": [url(3), url(1)], "skipped": 2}
        assert copy([]) == {"links": [], "skipped": 0}
        assert copy([clip_id(100), clip_id(200)] * 600) == {"links": [url(3), url(1)] * 600, "skipped": 0}
        assert copy(["missing"] * 20000) == {"links": [], "skipped": 20000}
        assert client.post(endpoint, json={"clip_ids": ["missing"] * 20001}).status_code == 422
        assert client.post(endpoint, json={"clip_ids": ["x" * 101]}).status_code == 422
        assert opened == []
        assert client.post(f"/api/clips/{clip_id(100)}/open").json()["url"] == url(3)
        assert client.post(f"/api/clips/{clip_id(300)}/open").status_code == 409
        assert opened == [url(3)]
        db.execute("UPDATE videos SET availability_status='unavailable' WHERE bvid=?", (bvid,))
        assert copy(draft) == {"links": [], "skipped": 4}
