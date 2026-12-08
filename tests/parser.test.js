'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Parser = require('../content/parser.js');

test('normalizes screen and audi labels cleanly and ignores analytics screen_name', () => {
  assert.equal(Parser.normalizeAudiLabel('SCREEN 7', 'ScreenName'), 'Screen 7');
  assert.equal(Parser.normalizeAudiLabel('AUDI-01', 'audiName'), 'Audi 1');
  assert.equal(Parser.normalizeAudiLabel('showtimes_page', 'screen_name'), '');
});

test('parses live BMS /api/v3/mobile/showtimes/byvenue response for AMBH', () => {
  const ambhResponse = {
    ShowDetails: [
      {
        Date: '20261217',
        Venues: { VenueCode: 'AMBH', VenueName: 'AMB Cinemas: Gachibowli' },
        Event: [
          {
            EventTitle: 'Avengers: Doomsday',
            EventGroup: 'EG00437704',
            ChildEvents: [
              {
                EventCode: 'ET00526287',
                EventName: 'Avengers: Doomsday (MS - Infinity Vision 2D) - English',
                EventLanguage: 'English',
                EventDimension: 'MS - Infinity Vision',
                ShowTimes: [
                  {
                    SessionId: '123290',
                    ShowTime: '10:00 AM',
                    ShowTimeCode: '1000',
                    Attributes: 'BARCO FLAGSHIP LASER DOLBY ATMOS',
                    ScreenName: 'SCREEN 7',
                    AvailStatus: '0'
                  },
                  {
                    SessionId: '122551',
                    ShowTime: '10:15 AM',
                    ShowTimeCode: '1015',
                    Attributes: 'HDR BY BARCO',
                    ScreenName: 'SCREEN 1',
                    AvailStatus: '0'
                  }
                ]
              },
              {
                EventCode: 'ET00439706',
                EventName: 'Avengers: Doomsday - English',
                EventLanguage: 'English',
                EventDimension: '2D',
                ShowTimes: [
                  {
                    SessionId: '123730',
                    ShowTime: '12:40 PM',
                    ShowTimeCode: '1240',
                    Attributes: 'BARCO FLAGSHIP LASER DOLBY ATMOS',
                    ScreenName: 'SCREEN 2',
                    AvailStatus: '1'
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  };

  const shows = Parser.parseByVenueResponse(ambhResponse, 'AMBH');
  assert.equal(shows.length, 3);
  assert.equal(shows[0].screenName, 'Screen 7');
  assert.equal(shows[1].screenName, 'Screen 1');
  assert.equal(shows[2].screenName, 'Screen 2');

  const matched = Parser.matchShowsToPills(shows, {
    movieSlug: 'avengers doomsday',
    pills: [
      { showTime: '10:00 AM', screenAttr: 'BARCO FLAGSHIP LASER DOLBY ATMOS', formatHeader: 'ENGLISH MS - INFINITY VISION' },
      { showTime: '10:15 AM', screenAttr: 'HDR BY BARCO', formatHeader: 'ENGLISH MS - INFINITY VISION' },
      { showTime: '12:40 PM', screenAttr: 'BARCO FLAGSHIP LASER DOLBY ATMOS', formatHeader: 'ENGLISH 2D' }
    ]
  });

  assert.equal(matched[0].screenName, 'Screen 7');
  assert.equal(matched[1].screenName, 'Screen 1');
  assert.equal(matched[2].screenName, 'Screen 2');
});

test('matches duplicate showtimes at Prasads (two 08:00 AM Infinity Vision 3D + one PCX Screen)', () => {
  const prhnResponse = {
    ShowDetails: [
      {
        Venues: { VenueCode: 'PRHN', VenueName: 'Prasads Multiplex: Hyderabad' },
        Event: [
          {
            EventTitle: 'Avengers: Doomsday',
            ChildEvents: [
              {
                EventCode: 'ET00526306',
                EventName: 'Avengers: Doomsday (MS-Infinity Vsn 3D) - English',
                EventLanguage: 'English',
                EventDimension: 'MS-Infinity Vsn 3d',
                ShowTimes: [
                  { SessionId: '259100', ShowTime: '08:00 AM', Attributes: 'Infinity Vision 3D', ScreenName: 'SCREEN 1' },
                  { SessionId: '259273', ShowTime: '08:00 AM', Attributes: 'PCX Screen', ScreenName: 'SCREEN 6' },
                  { SessionId: '259101', ShowTime: '08:00 AM', Attributes: 'Infinity Vision 3D', ScreenName: 'SCREEN 3' }
                ]
              }
            ]
          }
        ]
      }
    ]
  };

  const shows = Parser.parseByVenueResponse(prhnResponse, 'PRHN');
  const matched = Parser.matchShowsToPills(shows, {
    movieSlug: 'avengers doomsday',
    pills: [
      { showTime: '08:00 AM', screenAttr: 'INFINITY VISION 3D', formatHeader: 'ENGLISH MS-INFINITY VSN 3D' },
      { showTime: '08:00 AM', screenAttr: 'PCX SCREEN', formatHeader: 'ENGLISH MS-INFINITY VSN 3D' },
      { showTime: '08:00 AM', screenAttr: 'INFINITY VISION 3D', formatHeader: 'ENGLISH MS-INFINITY VSN 3D' }
    ]
  });

  assert.equal(matched[0].screenName, 'Screen 1');
  assert.equal(matched[1].screenName, 'Screen 6');
  assert.equal(matched[2].screenName, 'Screen 3');
});

test('extracts region code, date code, venue code, and movie slug from BMS URLs', () => {
  assert.equal(
    Parser.getRegionCodeFromUrl('https://in.bookmyshow.com/movies/hyderabad/avengers-doomsday/buytickets/ET00526320/20261217'),
    'HYD'
  );
  assert.equal(
    Parser.getRegionCodeFromUrl('https://in.bookmyshow.com/movies/bengaluru/some-movie/buytickets/ET000001/20261217'),
    'BANG'
  );
  assert.equal(
    Parser.extractMovieSlugFromUrl('https://in.bookmyshow.com/movies/hyderabad/avengers-doomsday/buytickets/ET00526320/20261217'),
    'avengers doomsday'
  );
  assert.equal(
    Parser.extractDateCodeFromHref('https://in.bookmyshow.com/cinemas/hyderabad/amb-cinemas-gachibowli/buytickets/AMBH/20261217'),
    '20261217'
  );
});

test('extracts venue, session, and date metadata from live BMS seat-layout URL', () => {
  const meta = Parser.extractContextMetadata(
    null,
    'https://in.bookmyshow.com/movies/hyd/seat-layout/ET00439706/AMBH/123730/20261217'
  );
  assert.equal(meta.venueCode, 'AMBH');
  assert.equal(meta.sessionId, '123730');
  assert.equal(meta.dateCode, '20261217');
  assert.equal(meta.regionCode, 'HYD');
});

test('sorts screen labels in natural numeric order and deduplicates', () => {
  assert.deepEqual(
    Parser.sortScreenLabels(['Screen 10', 'Screen 2', 'Screen 1', 'Screen 2', 'Audi 2', 'Audi 10', '']),
    ['Audi 2', 'Audi 10', 'Screen 1', 'Screen 2', 'Screen 10']
  );
});
