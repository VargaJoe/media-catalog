from pathlib import Path
import socket
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from pymarc import Field, MARCReader, Record, Subfield
from infrastructure import oszk_book_search as oszk


def field(tag, **values):
    return Field(tag=tag, indicators=[' ', ' '], subfields=[Subfield(code, value) for code, value in values.items()])


def pilot_record(record_id='000000003669', isbn='963-7485-19-8', year='1991', pages='19, [217] p.', surname='Smith,', given='Mark'):
    record = Record(force_utf8=True)
    record.add_field(Field(tag='001', data=record_id), field('020', a=isbn, j='fűzött'),
                     field('041', a='hunhun', h='eng'), field('100', a=surname, j=given),
                     field('245', a='A szamuráj kardja', c='Steve Jackson és Ian Livingstone ajánlata', e='írta Mark Smith és Jamie Thomson'),
                     field('260', b='Rakéta', c=year), field('300', a=pages, c='18 cm'),
                     field('700', a='Varsányi,', j='Mária', e='fordító'))
    return record


class OszkSearchTests(unittest.TestCase):
    def test_pilot_hunmarc_names_compound_pages_language_and_raw_evidence(self):
        result = oszk._parse_record(pilot_record(), '9789637485190')
        self.assertEqual(result.authors, ['Smith, Mark'])
        self.assertEqual(result.language, 'Hungarian')
        self.assertIsNone(result.original_language)
        self.assertEqual(result.format, 'Softcover')
        self.assertIsNone(result.pages)
        self.assertEqual(result.height, '18 cm')
        self.assertIsNone(result.height_mm)
        self.assertEqual(result.source_urls, ['https://nektar.oszk.hu/'])
        self.assertEqual(result.edition_match, 'exact_isbn')
        self.assertEqual(result.translators, ['Varsányi, Mária'])
        self.assertIsNone(result.extras)
        details = result.source_details
        self.assertEqual(details['record_id'], '000000003669')
        self.assertEqual(details['database'], 'tagetes2.oszk.hu:1616/ANY')
        self.assertIn('$jMark', details['field_evidence']['authors'])
        self.assertIn('19, [217] p.', details['field_evidence']['pages'])
        self.assertIn('$heng', details['field_evidence']['original_language'])
        self.assertNotIn('$a', details['field_evidence']['original_language'])
        self.assertNotIn('19, [217] p.', details['field_evidence']['authors'])
        self.assertIn('$cSteve Jackson és Ian Livingstone ajánlata', details['raw_record'])
        self.assertTrue(any(note['field'] == 'pages' and note['value'] == '19, [217] p.' for note in details['notes']))
        self.assertTrue(any(note['field'] == 'height' and note['value'] == '18 cm' for note in details['notes']))
        self.assertLess(len(details['raw_record']), 20000)

    def test_hawk_pilot_name_and_single_page_count(self):
        result = oszk._parse_record(pilot_record(isbn='963-7457-51-8', year='1992', pages='184 p.', surname='Green,', given='Simon R.'), '9637457518')
        self.assertEqual(result.authors, ['Green, Simon R.'])
        self.assertEqual(result.pages, 184)
        self.assertEqual(result.publication_year, 1992)

    def test_hunmarc_component_title_retains_volume_and_does_not_copy_parent_imprint(self):
        # Shape of the live Vadvirágok 2. record 000000611100. It has no 245.
        record = pilot_record(record_id='000000611100', isbn='963-11-3680-9', pages='63 p.')
        record.leader = '00989aad a2200289 ir4500'  # live HUNMARC leader (component code d)
        record.remove_fields('245', '260', '300')
        record.add_field(field('260', c='1984, cop. 1976', f='Kossuth'), field('300', a='63 p.'),
                         field('787', t='Vadvirágok.', v='2.', w='607851', d='[Bp.] Móra 1978-1984', b='3. kiad.',
                               k='Búvár zsebkönyvek 0324-3168'))
        result = oszk._parse_record(record, '9631136809')
        self.assertEqual(result.title, 'Vadvirágok.')
        self.assertEqual(result.issue_no, '2.')
        self.assertEqual(result.series, 'Búvár zsebkönyvek')
        self.assertEqual(result.pages, 63)
        self.assertIsNone(result.publication_year)
        self.assertIsNone(result.publisher)
        self.assertIsNone(result.edition)
        self.assertIsNone(result.height_mm)
        self.assertIsNone(result.extras)
        self.assertIn('$w607851', result.source_details['field_evidence']['title'])
        self.assertIn('$kBúvár zsebkönyvek 0324-3168', result.source_details['field_evidence']['series'])
        self.assertNotIn('Móra', result.source_details['field_evidence']['series'])
        self.assertTrue(any(note['field'] == 'publication_year' for note in result.source_details['notes']))
        record.add_field(field('787', t='Another work', v='1', w='123'))
        self.assertIsNone(oszk._parse_record(record, '9631136809'))
        record.remove_fields('787')
        record.add_field(field('787', t='Related title', v='1', w='123'))
        record.leader = record.leader[:7] + 'm' + record.leader[8:]
        self.assertIsNone(oszk._parse_record(record, '9631136809'))

    def test_explicit_contributor_roles_keep_unlabeled_names_and_analytic_works_out_of_authors(self):
        record = pilot_record()
        record.add_field(field('700', a='Thomson,', j='Jamie', e='szerző'),
                         field('700', a='Smith,', j='Mark', **{'4': 'aut'}),
                         field('700', a='Painter,', j='Pat', **{'4': 'ill.'}),
                         field('700', a='Editor,', j='Ed', **{'4': 'szerk.'}),
                         field('700', a='Cover,', j='Chris', **{'4': 'cov'}),
                         field('700', a='Unknown,', j='Una'),
                         field('700', a='Foreword,', j='Fran', **{'4': 'wpr'}),
                         field('700', a='Related,', j='Ron', t='Another work', **{'4': 'aut'}),
                         field('700', a='Component,', j='Cam', **{'4': 'aut', '8': '2'}))
        analytic = field('700', a='Analytic,', j='Al', **{'4': 'aut'})
        analytic.indicators = ['1', '2']
        record.add_field(analytic)
        result = oszk._parse_record(record)
        self.assertEqual(result.authors, ['Smith, Mark', 'Thomson, Jamie'])
        self.assertEqual(result.translators, ['Varsányi, Mária'])
        self.assertEqual(result.illustrators, ['Painter, Pat'])
        self.assertEqual(result.editors, ['Editor, Ed'])
        self.assertEqual(result.cover_artists, ['Cover, Chris'])
        unknown = [note['value'] for note in result.source_details['notes'] if note['field'] == 'contributors']
        self.assertEqual(unknown, ['Unknown, Una; Foreword, Fran; Related, Ron; Component, Cam; Analytic, Al'])
        self.assertIn('$4ill.', result.source_details['field_evidence']['illustrators'])
        self.assertNotIn('Unknown', result.source_details['field_evidence']['authors'])

    def test_series_statement_and_volume_with_uniform_original_title_and_subject_subdivisions(self):
        record = pilot_record(pages='236 p.')
        record.add_field(field('490', a='(Kalandkönyvek', v='7.)', x='1234-5678'),
                         field('830', a='Kalandok könyvtára', v='7.'),
                         field('240', a='The way of the tiger', b='An adventure', i='magyar'),
                         field('650', a='Ifjúsági irodalom', x='Kaland', y='20. század', v='Regények', **{'2': 'oszk'}),
                         field('651', a='Japán', x='Történelem', y='Középkor'))
        result = oszk._parse_record(record)
        self.assertEqual(result.series, 'Kalandkönyvek')
        self.assertEqual(result.issue_no, '7.')
        self.assertEqual(result.original_title, 'The way of the tiger')
        self.assertEqual(result.original_subtitle, 'An adventure')
        self.assertEqual(result.subjects, 'Ifjúsági irodalom — Kaland — 20. század — Regények; Japán — Történelem — Középkor')
        self.assertIsNone(result.genre)
        self.assertNotIn('$2oszk', result.source_details['field_evidence']['subjects'])
        self.assertNotIn('1234-5678', result.series)
        self.assertIn('$v7.)', result.source_details['field_evidence']['issue_no'])

    def test_multiple_series_and_collection_titles_remain_readable_source_notes(self):
        record = pilot_record()
        record.add_field(field('490', a='First series', v='1.'), field('490', a='Second series', v='2.'),
                         field('240', a='Selected stories', i='magyar'), field('730', a='Another story', i='magyar'))
        result = oszk._parse_record(record)
        self.assertIsNone(result.series)
        self.assertIsNone(result.issue_no)
        self.assertIsNone(result.original_title)
        self.assertEqual({note['field'] for note in result.source_details['notes']} & {'series', 'issue_no', 'original_title'},
                         {'series', 'issue_no', 'original_title'})
        record.remove_fields('490', '730')
        record.add_field(field('830', a='Canonical series', v='12.'))
        self.assertEqual(oszk._parse_record(record).series, 'Canonical series')

    def test_uniform_title_without_translation_marker_is_not_inferred_as_original(self):
        record = pilot_record()
        record.add_field(field('240', a='A szamuráj kardja'))
        self.assertIsNone(oszk._parse_record(record).original_title)

    def test_series_issn_cleanup_does_not_remove_a_trailing_year_range(self):
        self.assertEqual(oszk._linked_series_value('Búvár zsebkönyvek 0324-3168'), 'Búvár zsebkönyvek')
        self.assertEqual(oszk._linked_series_value('Búvár zsebkönyvek ISSN 0324-3168'), 'Búvár zsebkönyvek')
        self.assertEqual(oszk._linked_series_value('A háború története 1914-1918'), 'A háború története 1914-1918')

    def test_original_and_intermediary_languages_are_not_conflated(self):
        record = pilot_record()
        record.remove_fields('041')
        record.add_field(field('041', a='hunhun', h='gerjap'))
        result = oszk._parse_record(record)
        self.assertEqual(result.language, 'Hungarian')
        self.assertIsNone(result.original_language)
        self.assertIn('$hgerjap', result.source_details['field_evidence']['original_language'])
        self.assertTrue(any(note['field'] == 'original_language' and note['value'] == 'gerjap'
                            for note in result.source_details['notes']))
        record.remove_fields('041')
        record.add_field(field('041', a='hunhun'))
        self.assertIsNone(oszk._parse_record(record).original_language)

    def test_multiple_explicit_roles_and_original_in_bilingual_uniform_title(self):
        record = pilot_record()
        record.add_field(Field(tag='700', indicators=['1', '1'], subfields=[
            Subfield('a', 'Multi,'), Subfield('j', 'Mária'), Subfield('e', ' Fordító. '), Subfield('4', 'ill.')]),
                         field('700', a='Borító,', j='Béla', e='borítótervező'),
                         field('130', a='Original title', l='angol, magyar'))
        result = oszk._parse_record(record)
        self.assertEqual(result.translators, ['Varsányi, Mária', 'Multi, Mária'])
        self.assertEqual(result.illustrators, ['Multi, Mária'])
        self.assertEqual(result.cover_artists, ['Borító, Béla'])
        self.assertEqual(result.original_title, 'Original title')
        self.assertIn('$langol, magyar', result.source_details['field_evidence']['original_title'])

    def test_approximate_and_copyright_years_are_not_accepted_as_publication_year(self):
        for year in ('[1991]', '1991?', 'cop. 1991', '1984, cop. 1976', '1978-1984'):
            with self.subTest(year=year):
                result = oszk._parse_record(pilot_record(year=year))
                self.assertIsNone(result.publication_year)
                self.assertTrue(any(note['field'] == 'publication_year' and note['value'] == year
                                    for note in result.source_details['notes']))

    def test_all_source_fields_retained_once_with_bounded_per_field_evidence(self):
        record = pilot_record(pages='236 p.')
        for index in range(80):
            record.add_field(field('700', a=f'Author{index}', j='Given', e='szerző'))
        record.add_field(field('852', a='Stack location'), field('500', a='Other source detail'))
        result = oszk._parse_record(record)
        self.assertIn('Stack location', result.source_details['raw_record'])
        self.assertIn('Other source detail', result.source_details['raw_record'])
        self.assertLessEqual(len(result.source_details['field_evidence']['authors']), 2000)
        self.assertIn('további adatok a teljes rekordban', result.source_details['field_evidence']['authors'])
        record.add_field(field('500', a='x' * 20000))
        self.assertIsNone(oszk._parse_record(record))

    def test_multiple_extents_years_and_264_copyright_do_not_select_arbitrary_values(self):
        record = pilot_record(pages='236 p.')
        record.add_field(field('300', a='100 p.', c='20 cm'), field('260', c='1992'))
        result = oszk._parse_record(record)
        self.assertIsNone(result.pages)
        self.assertIsNone(result.height)
        self.assertIsNone(result.publication_year)
        record.remove_fields('260')
        copyright_field = field('264', b='Copyright holder', c='1991')
        copyright_field.indicators = [' ', '4']
        record.add_field(copyright_field)
        result = oszk._parse_record(record)
        self.assertIsNone(result.publisher)
        self.assertIsNone(result.publication_year)
        publication = field('264', b='Actual publisher', c='1993')
        publication.indicators = [' ', '1']
        record.add_field(publication)
        result = oszk._parse_record(record)
        self.assertEqual(result.publisher, 'Actual publisher')
        self.assertEqual(result.publication_year, 1993)
        self.assertNotIn('Copyright holder', result.source_details['field_evidence']['publisher'])

    def test_many_unlabeled_names_and_dimensions_fit_shared_source_details_contract(self):
        from domain.enrichment import SourceDetails
        record = pilot_record(pages='236 p.')
        for index in range(60):
            record.add_field(field('700', a=f'Unlabeled{index}' + 'x' * 70, j='Given'))
        for index in range(35):
            record.add_field(field('300', c=f'{index + 20} cm'))
        result = oszk._parse_record(record)
        details = SourceDetails.model_validate(result.source_details)
        self.assertEqual(result.authors, ['Smith, Mark'])
        self.assertLessEqual(len(details.notes), 30)
        self.assertTrue(all(len(note.value) <= 2000 for note in details.notes))
        self.assertTrue(any(note.field == 'contributors' and 'további adatok a teljes rekordban' in note.value
                            for note in details.notes))
        self.assertTrue(any(note.field == 'source_record' for note in details.notes))
        self.assertIn('Unlabeled59', details.raw_record)
        self.assertIn('$c54 cm', details.raw_record)

    def test_offline_vadviragok_record_when_source_audit_fixture_is_available(self):
        fixture = Path(__file__).resolve().parents[1] / 'artifacts/source-audit/oszk-vadviragok.marc'
        if not fixture.exists():
            self.skipTest('Local real OSZK source-audit fixture is unavailable')
        record = next(MARCReader(fixture.read_bytes(), to_unicode=True, force_utf8=True))
        result = oszk._parse_record(record, '9631136809')
        self.assertEqual(result.title, 'Vadvirágok.')
        self.assertEqual(result.authors, ['Nagy, Éva D.'])
        self.assertEqual(result.series, 'Búvár zsebkönyvek')
        self.assertEqual(result.issue_no, '2.')
        self.assertEqual(result.pages, 63)
        self.assertEqual(result.illustrators, [])
        self.assertIsNone(result.publication_year)
        self.assertIsNone(result.publisher)
        self.assertIsNone(result.edition)
        self.assertIsNone(result.extras)
        self.assertIn('Csapody', result.source_details['raw_record'])
        self.assertTrue(any(note['field'] == 'contributors' and note['value'] == 'Csapody, Vera'
                            for note in result.source_details['notes']))

    @patch.object(oszk, '_TimedConnection')
    def test_same_isbn_different_year_records_remain_distinct_bounded_one_query(self, connection_class):
        older = pilot_record(record_id='000003776620', isbn='978-963-437-641-5', year='2019', pages='368 p.')
        newer = pilot_record(record_id='000003813681', isbn='978-963-437-641-5', year='2020', pages='368 p.')
        for record in (older, newer):
            record.remove_fields('100', '020')
            record.add_field(field('020', a='978-963-437-641-5', j='kötött'), field('250', a='3. átd., jav. kiad.'))
        connection = connection_class.return_value
        connection.search.return_value = [SimpleNamespace(data=record.as_marc()) for record in (older, newer)]
        results = oszk.search_oszk(isbn='9789634376415', title='ignored', limit=100)
        self.assertEqual([r.publication_year for r in results], [2019, 2020])
        self.assertEqual([r.source_id for r in results], ['000003776620', '000003813681'])
        self.assertEqual([r.pages for r in results], [368, 368])
        self.assertTrue(all(r.edition == '3. átd., jav. kiad.' and r.format == 'Hardcover' and not r.authors for r in results))
        self.assertEqual(connection.presentChunk, 5)
        connection.search.assert_called_once()
        connection.connect.assert_called_once()
        connection.close.assert_called_once()
        connection_class.assert_called_once_with('tagetes2.oszk.hu', 1616, connect=False)

    @patch.object(oszk, '_TimedConnection')
    def test_sdk_octet_string_restores_marc_bytes_and_hungarian_text(self, connection_class):
        connection = connection_class.return_value
        record = pilot_record(pages='236 p.')
        connection.search.return_value = [SimpleNamespace(data=record.as_marc().decode('latin1'))]
        result, = oszk.search_oszk(isbn='9637485198')
        self.assertEqual(result.title, 'A szamuráj kardja')
        self.assertEqual(result.publisher, 'Rakéta')
        self.assertEqual(result.pages, 236)
        connection.search.assert_called_once()
        connection.close.assert_called_once()

    @patch.object(oszk, '_TimedConnection')
    def test_wrong_record_isbn_rejected_without_retry(self, connection_class):
        connection = connection_class.return_value
        connection.search.return_value = [SimpleNamespace(data=pilot_record().as_marc())]
        self.assertEqual(oszk.search_oszk(isbn='9789634376415'), [])
        connection.search.assert_called_once()
        connection.close.assert_called_once()

    @patch.object(oszk, '_TimedConnection')
    def test_invalid_isbn_never_falls_back_to_title(self, connection_class):
        for isbn in ('9789634376410', '9637485190', 'isbn-not-valid', '123', '9789634376415 extra'):
            with self.subTest(isbn=isbn), self.assertRaises(ValueError):
                oszk.search_oszk(isbn=isbn, title='Title')
        connection_class.assert_not_called()
        self.assertEqual(oszk._isbn_key('963 7485 19 8'), '9789637485190')
        self.assertEqual(oszk._isbn('0-8044-2957-X'), '080442957X')

    def test_title_query_is_escaped_and_unverified(self):
        query = oszk._query('A "quoted" title', 'Author\\Name', None)
        self.assertIn('\\"quoted\\"', query)
        self.assertIn('Author\\\\Name', query)
        self.assertTrue(query.startswith('@and '))
        oszk.zoom.Query('PQF', query)  # Actual SDK parser accepts escaped literals.
        self.assertEqual(oszk._parse_record(pilot_record()).edition_match, 'unverified')

    @patch.object(oszk, '_TimedConnection')
    def test_connection_failure_is_closed_without_retry(self, connection_class):
        connection = connection_class.return_value
        connection.connect.side_effect = TimeoutError('timed out')
        with self.assertRaises(TimeoutError):
            oszk.search_oszk(isbn='9637485198')
        connection.connect.assert_called_once()
        connection.search.assert_not_called()
        connection.close.assert_called_once()

    @patch.object(oszk.socket, 'socket')
    @patch.object(oszk.time, 'monotonic', side_effect=[100, 101, 104, 116])
    def test_socket_deadline_is_per_connection_and_never_changes_global_timeout(self, clock, socket_factory):
        default_timeout = socket.getdefaulttimeout()
        owned = oszk._DeadlineSocket()
        owned.connect(('tagetes2.oszk.hu', 1616))
        owned.send(b'query')
        self.assertEqual([args.args[0] for args in socket_factory.return_value.settimeout.call_args_list], [14, 11])
        socket_factory.return_value.sendall.assert_called_once_with(b'query')
        with self.assertRaises(TimeoutError):
            owned.recv(100)
        owned.close()
        socket_factory.return_value.close.assert_called_once()
        self.assertEqual(socket.getdefaulttimeout(), default_timeout)

    @patch.object(oszk.socket, 'socket')
    def test_real_sdk_exchange_with_mocked_peer(self, socket_factory):
        # Encode peer replies with the SDK and let real Client/zoom code decode
        # them. No network, no mocked transact/search methods.
        peer_socket = MagicMock()
        peer = oszk.z3950.Server(peer_socket)
        peer.init(oszk.z3950.make_initreq(['namedResultSets'], implementationId='test', implementationName='test', implementationVersion='1'))
        init_reply = bytes(peer_socket.send.call_args.args[0])
        response = oszk.z3950.SearchResponse()
        response.resultCount = 0
        response.numberOfRecordsReturned = 0
        response.nextResultSetPosition = 1
        response.searchStatus = 1
        response.resultSetStatus = 0
        response.presentStatus = 0
        response.records = ('responseRecords', [])
        search_reply = bytes(oszk.z3950.asn1.Ctx().encode(oszk.z3950.APDU, ('searchResponse', response)))
        socket_factory.return_value.recv.side_effect = [init_reply, search_reply]
        self.assertEqual(oszk.search_oszk(isbn='9637485198'), [])
        self.assertEqual(socket_factory.return_value.sendall.call_count, 2)
        socket_factory.return_value.send.assert_not_called()
        socket_factory.return_value.close.assert_called_once()

    @patch.object(oszk.socket, 'socket')
    def test_negotiated_utf8_query_roundtrips_asn1_and_preserves_marc_bytes(self, socket_factory):
        title = 'Őrült űrhajós álma'
        author = 'Antoine de Saint-Exupéry'
        peer_socket = MagicMock()
        peer = oszk.z3950.Server(peer_socket)
        init = oszk.z3950.make_initreq(['namedResultSets'], v3=True, negotiate_charset=True,
                                     implementationId='test', implementationName='test', implementationVersion='1')
        proposal = oszk.z3950.CharsetNegotReq(['utf-8'], None, False)
        oszk.z3950.set_charset_negot(init, proposal.pack_proposal(), True)
        peer.init(init)
        init_reply = bytes(peer_socket.send.call_args.args[0])

        search = oszk.z3950.SearchResponse()
        search.resultCount = 1
        search.numberOfRecordsReturned = 0
        search.nextResultSetPosition = 1
        search.searchStatus = 1
        search.resultSetStatus = 0
        search.presentStatus = 0
        search.records = ('responseRecords', [])
        search_reply = bytes(peer.encode_ctx.encode(oszk.z3950.APDU, ('searchResponse', search)))

        record = pilot_record(surname='Saint-Exupéry,', given='Antoine de')
        record.remove_fields('245')
        record.add_field(field('245', a=title))
        external = oszk.z3950.asn1.EXTERNAL()
        external.direct_reference = oszk.z3950.Z3950_RECSYN_USMARC_ov
        external.encoding = ('octet-aligned', record.as_marc())
        name_record = oszk.z3950.NamePlusRecord()
        name_record.name = 'ANY'
        name_record.record = ('retrievalRecord', external)
        present = oszk.z3950.PresentResponse()
        present.numberOfRecordsReturned = 1
        present.nextResultSetPosition = 2
        present.presentStatus = 0
        present.records = ('responseRecords', [name_record])
        present_reply = bytes(peer.encode_ctx.encode(oszk.z3950.APDU, ('presentResponse', present)))
        socket_factory.return_value.recv.side_effect = [init_reply, search_reply, present_reply]

        result, = oszk.search_oszk(title=title, author=author)
        self.assertEqual(result.title, title)
        self.assertEqual(result.authors, ['Saint-Exupéry, Antoine de'])
        packets = [bytes(call.args[0]) for call in socket_factory.return_value.sendall.call_args_list]
        self.assertEqual(len(packets), 3)
        kind, emitted_init = oszk.z3950.asn1.decode(oszk.z3950.APDU, packets[0])
        self.assertEqual(kind, 'initRequest')
        offered = oszk.z3950.CharsetNegotReq()
        offered.unpack_proposal(oszk.z3950.get_charset_negot(emitted_init))
        self.assertEqual(offered.charset_list, ['utf-8'])
        self.assertFalse(offered.records_in_charsets)
        kind, emitted_search = oszk.z3950.asn1.decode(oszk.z3950.APDU, packets[1])
        self.assertEqual(kind, 'searchRequest')
        conjunction = emitted_search.query[1].rpn[1]
        terms = [rpn[1][1].term for rpn in (conjunction.rpn1, conjunction.rpn2)]
        self.assertEqual([kind for kind, text in terms], ['general', 'general'])
        self.assertEqual([text.encode('latin1').decode('utf-8') for kind, text in terms], [title, author])
        self.assertIn(title.encode('utf-8'), packets[1])
        self.assertIn(author.encode('utf-8'), packets[1])
        socket_factory.return_value.close.assert_called_once()

    @patch.object(oszk, '_DeadlineSocket')
    def test_target_without_charset_reply_still_encodes_utf8_query(self, socket_factory):
        response = SimpleNamespace(protocolVersion={'version_3': True},
                                   options={'namedResultSets': True, 'negotiation': False})
        with patch.object(oszk._TimedClient, 'transact', return_value=response):
            client = oszk._TimedClient('host', 1616)
        request = oszk._utf8_query(oszk._query('Őrült űrhajós álma', 'Saint-Exupéry', None))
        search = oszk.z3950.make_sreq(request.query, ['ANY'], 'test')
        packet = client.encode_ctx.encode(oszk.z3950.APDU, ('searchRequest', search))
        client.decode_ctx.feed(packet)
        kind, decoded = client.decode_ctx.get_first_decoded()
        self.assertEqual(kind, 'searchRequest')
        conjunction = decoded.query[1].rpn[1]
        terms = [rpn[1][1].term[1] for rpn in (conjunction.rpn1, conjunction.rpn2)]
        self.assertEqual([text.encode('latin1').decode('utf-8') for text in terms],
                         ['Őrült űrhajós álma', 'Saint-Exupéry'])
        self.assertEqual(decoded.databaseNames, ['ANY'])
        client._owned_socket.close()
        socket_factory.return_value.close.assert_called_once()

    @patch.object(oszk, '_DeadlineSocket')
    def test_target_cannot_select_unoffered_charset(self, socket_factory):
        response = SimpleNamespace(protocolVersion={'version_3': True},
                                   options={'namedResultSets': True, 'negotiation': True})
        selected = oszk.z3950.CharsetNegotResp('iso-8859-2', None, False)
        oszk.z3950.set_charset_negot(response, selected.pack_negot_resp(), True)
        with patch.object(oszk._TimedClient, 'transact', return_value=response) as transact:
            with self.assertRaises(oszk.zoom.ProtocolError):
                oszk._TimedClient('host', 1616)
        transact.assert_called_once()
        socket_factory.return_value.close.assert_called_once()

    @patch.object(oszk, '_DeadlineSocket')
    def test_sdk_handshake_uses_owned_socket_and_closes_on_failure(self, socket_factory):
        response = SimpleNamespace(protocolVersion={'version_3': True},
                                   options={'namedResultSets': True, 'negotiation': False})
        with patch.object(oszk._TimedClient, 'transact', return_value=response) as transact:
            connection = oszk._TimedConnection('host', 1616, connect=False)
            connection.connect()
            self.assertEqual(transact.call_args.args[0][0], 'initRequest')
            self.assertEqual(connection._cli.max_to_request, 5)
            self.assertEqual(connection._cli.charset_name, 'utf-8')
            self.assertFalse(connection._cli.charsets_in_records)
            socket_factory.return_value.connect.assert_called_once_with(('host', 1616))
            connection.close()
        socket_factory.return_value.close.assert_called_once()
        socket_factory.reset_mock()
        with patch.object(oszk._TimedClient, 'transact', side_effect=TimeoutError('timeout')):
            with self.assertRaises(TimeoutError):
                oszk._TimedClient('host', 1616)
        socket_factory.return_value.close.assert_called_once()


if __name__ == '__main__':
    unittest.main()
