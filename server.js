'use strict';

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');
const RssParser = require('rss-parser');
const path = require('path');
const fs = require('fs');
const pdfParse = require('pdf-parse');

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(__dirname));

// ─────────────────────────────────────────────
// 공통 헬퍼
// ─────────────────────────────────────────────

const rssParser = new RssParser({
    timeout: 20000,
    customFields: { item: ['source', 'description'] },
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    }
});

const httpClient = axios.create({
    timeout: 20000,
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    }
});

/**
 * Google News RSS에서 원문 기사 URL 추출
 * content 안의 href를 우선 사용, 없으면 link 사용
 */
function extractOriginalUrl(item) {
    if (item.content) {
        const m = item.content.match(/href="(https?:\/\/[^"]+)"/);
        if (m && !m[1].includes('news.google.com')) return m[1];
    }
    // Google RSS 리다이렉트 URL 그대로 반환 (브라우저에서 실제 원문으로 리다이렉트됨)
    return item.link || '';
}

/**
 * Google News RSS 제목에서 언론사 분리
 * "기사 제목 - 언론사명" 패턴
 * 언론사명이 제목 안에 한번 더 포함된 경우도 제거
 */
function parseTitleAndPress(rawTitle) {
    const m = rawTitle.match(/^(.+?)\s+-\s+([^-]+)$/);
    if (m) {
        let title = m[1].trim();
        const press = m[2].trim();
        // 제목 끝에 " - 언론사" 패턴 중복 제거
        const dupPattern = new RegExp(`\\s*-\\s*${press.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);
        title = title.replace(dupPattern, '').trim();
        return { title, press };
    }
    return { title: rawTitle.trim(), press: '알 수 없음' };
}

/**
 * pubDate를 YYYY-MM-DD로 변환
 */
function formatDate(dateStr) {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
}

/**
 * 날짜 범위 필터: YYYY-MM-DD 문자열 기준
 */
function isInDateRange(dateStr, startDate, endDate) {
    if (!dateStr || !startDate || !endDate) return true;
    const d = dateStr.substring(0, 10);
    return d >= startDate && d <= endDate;
}

// ─────────────────────────────────────────────
// Google News RSS 수집
// ─────────────────────────────────────────────

async function fetchGoogleNewsRSS(keyword, startDate, endDate) {
    const dateQuery = startDate && endDate
        ? ` after:${startDate} before:${endDate}`
        : '';
    const query = keyword + dateQuery;
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=ko&gl=KR&ceid=KR:ko`;

    const feed = await rssParser.parseURL(url);
    const results = [];

    for (const item of feed.items) {
        const { title, press } = parseTitleAndPress(item.title || '');
        const date = formatDate(item.pubDate);

        // 날짜 필터 (after/before 쿼리가 완벽하지 않으므로 클라이언트 측도 한번 더)
        if (startDate && endDate && !isInDateRange(date, startDate, endDate)) continue;

        // Google News contentSnippet은 "제목 제목 언론사" 형태로 중복 → 사용 안 함
        results.push({
            org: press,
            title: title,
            date: date,
            url: extractOriginalUrl(item),
            snippet: ''
        });
    }

    return results;
}

// ─────────────────────────────────────────────
// 복지부 보도자료 크롤링
// ─────────────────────────────────────────────

async function fetchMohwPressReleases(keyword, startDate, endDate, page) {
    const results = [];
    const maxPages = 5; // 최대 5페이지 수집
    let currentPage = page || 1;
    let pageCount = 0;

    while (pageCount < maxPages) {
        const url = `https://www.mohw.go.kr/board.es?mid=a10503000000&bid=0027&act=list&nPage=${currentPage}`;

        let res;
        try {
            res = await httpClient.get(url);
        } catch (e) {
            console.error('MOHW fetch error:', e.message);
            break;
        }

        const $ = cheerio.load(res.data);
        let pageHasArticles = false;
        let stopEarly = false;

        $('tr').each(function () {
            const row = $(this);
            const titleAnchor = row.find('a[href*="act=view"]');
            const rawTitle = titleAnchor.text().replace('새글', '').trim();
            const href = titleAnchor.attr('href');
            if (!rawTitle || !href) return;

            // 날짜 추출
            let dateText = '';
            row.find('td').each(function () {
                const text = $(this).text().trim();
                if (/^\d{4}-\d{2}-\d{2}$/.test(text)) dateText = text;
            });

            // 날짜 범위 초과 시 조기 종료
            if (startDate && dateText && dateText < startDate) {
                stopEarly = true;
                return false; // jQuery each break
            }

            // 날짜 범위 필터
            if (!isInDateRange(dateText, startDate, endDate)) return;

            // 키워드 필터 (키워드가 있을 때만 - 없으면 모두 수집)
            if (keyword && keyword.trim() && !rawTitle.includes(keyword.trim())) return;

            pageHasArticles = true;
            results.push({
                org: '보건복지부(공식)',
                title: rawTitle,
                date: dateText,
                url: 'https://www.mohw.go.kr' + href,
                snippet: ''
            });
        });

        if (stopEarly || !pageHasArticles) break;
        currentPage++;
        pageCount++;
    }

    return results;
}

// ─────────────────────────────────────────────
// 주제 클러스터링 엔진 (실제 기사 내용 기반)
// ─────────────────────────────────────────────

const WELFARE_TOPICS = [
    { key: '기초연금', label: '기초연금 및 노인 소득보장', keywords: ['기초연금', '노인연금', '소득하위', '연금개편', '연금'] },
    { key: '고독사', label: '고독사 예방 및 위기가구', keywords: ['고독사', '1인가구', '고립', '위기가구', '돌봄'] },
    { key: '의료급여', label: '의료급여 및 부양의무자', keywords: ['의료급여', '부양의무', '의료비', '건강보험'] },
    { key: '생계급여', label: '생계급여 및 기초생활보장', keywords: ['생계급여', '중위소득', '기초생활', '수급자'] },
    { key: '아동복지', label: '아동·청소년 복지', keywords: ['아동', '청소년', '늘봄', '돌봄서비스', '보육', '영유아'] },
    { key: '장애인', label: '장애인 복지 및 활동지원', keywords: ['장애인', '활동지원', '장애급여', '발달장애'] },
    { key: '노인돌봄', label: '노인맞춤돌봄 및 요양', keywords: ['노인돌봄', '맞춤돌봄', '요양', '장기요양', '요양원'] },
    { key: '긴급복지', label: '긴급복지지원', keywords: ['긴급복지', '위기지원', '긴급지원'] },
    { key: '주거복지', label: '주거 및 임대 지원', keywords: ['주거급여', '임대', '주거', '전세', '월세', '공공주택'] },
    { key: '고용복지', label: '고용·자활 지원', keywords: ['자활', '고용', '취업', '일자리', '고용보험'] },
];

/** 한글 불용어 */
const STOPWORDS_KR = new Set([
    '이','가','을','를','은','는','의','에','와','과','도','로','으로','에서','에게','까지','부터',
    '하다','있다','되다','하는','있는','되는','위한','대한','관한','통한','따른','기반','위해',
    '및','등','것','더','또','이번','지난','올해','내년','해','년','월','일','오는','현재',
    '전국','지역','전체','모든','각','이후','이전','다시','새로','처음','최근','가장',
    '시','도','구','군','읍','면','동','관련','통해','내','중','만','만큼','수','때',
    '대해','관해','통한','위한','따라','받는','하며','이어','이날','있어','경우',
    '지원','사업','안내','시스템','서비스','제도','정책','현황','결과','방안','추진','강화',
    '개선','확대','도입','시행','운영','실시','진행','추가','변경','적용','발표','예정',
    '만원','억원','조원','천원','백원','만명','천명','백명','만가구','천가구',
    '받는다','된다','한다','있다','없다','했다','한다','된다','나타났다','밝혔다',
    '이후','이상','이하','미만','초과',
    '올해','작년','내년','올해부터','올해까지','하반기','상반기','분기',
    '정부','국회','청와대','국민','시민','사람','가구','세대','가정','가족',
]);

// 정책 이슈 분류 사전
// 기사 제목에서 이 단어가 등장하면 해당 이슈 유형으로 분류
const ISSUE_DICT = [
    { label: '선정기준 개편',    words: ['선정기준','선정액','기준액','기준선','기준완화','기준조정','기준개편'] },
    { label: '지급액 인상·조정', words: ['인상','인하','인상분','인상률','올린다','올랐','올해부터','2.3%','금액','상향','조정','수령액','지급액'] },
    { label: '수급자 확대·축소', words: ['수급자','수급권','수급대상','대상확대','대상자','탈락','제외','편입','늘어','줄어','증가','감소'] },
    { label: '사각지대 발굴',    words: ['사각지대','비수급','빈곤층','제외','누락','발굴','복지망'] },
    { label: '노인 독거·고립',   words: ['독거노인','1인가구','노인가구','고령','고령자','어르신','혼자','고립'] },
    { label: '소득인정액 기준',  words: ['소득인정액','소득기준','소득하위','소득수준','228만','228','중위소득'] },
    { label: '국민연금 연계',    words: ['국민연금','연금연계','연금감액','연금수급','연계감액','연금개혁'] },
    { label: '부양의무자 기준',  words: ['부양의무자','부양의무','부양능력','부양','가족부양'] },
    { label: '재정 효과 분석',   words: ['재정','예산','비용','효과','재원','절감','부담'] },
    { label: '제도 개편 논의',   words: ['개편','개혁','개선방안','논의','검토','방향','의견','법안','개정'] },
];

/**
 * 클러스터 기사들의 제목을 분석하여 가장 지배적인 이슈 유형 반환
 */
function detectIssueLabel(articles) {
    const scores = ISSUE_DICT.map(function(issue) {
        let score = 0;
        articles.forEach(function(a) {
            if (!a.title) return;
            issue.words.forEach(function(w) {
                if (a.title.includes(w)) score++;
            });
        });
        return { label: issue.label, score };
    });
    scores.sort((a, b) => b.score - a.score);
    // 1위와 2위 모두 score가 있으면 함께 반환
    const top = scores.filter(s => s.score > 0).slice(0, 2);
    return top.length > 0 ? top : null;
}

/**
 * 클러스터 기사들에서 대표 수치/키워드 추출
 * 예: "228만원", "2.3%", "70%" 등
 */
function extractRepresentativeValue(articles) {
    const numPatterns = [
        /\d+\.?\d*%/g,            // 퍼센트
        /\d+만\s*원/g,            // 만원
        /\d{3,}만원/g,
        /소득\s*하위\s*\d+%/g,    // 소득하위 n%
        /중위소득\s*\d+%/g,
    ];
    const found = {};
    articles.forEach(function(a) {
        if (!a.title) return;
        numPatterns.forEach(function(pat) {
            const matches = a.title.match(pat) || [];
            matches.forEach(function(m) {
                const key = m.replace(/\s/g, '');
                found[key] = (found[key] || 0) + 1;
            });
        });
    });
    const sorted = Object.entries(found).sort((a, b) => b[1] - a[1]);
    return sorted.length > 0 ? sorted[0][0] : null;
}

/**
 * 클러스터 기사들의 주요 공동 등장 명사 추출 (서브키워드 제외)
 */
function extractCoTerms(articles, mainKw, subKw) {
    const freq = {};
    articles.forEach(function(a) {
        if (!a.title) return;
        const words = a.title.match(/[가-힣]{2,6}/g) || [];
        const seen = new Set();
        words.forEach(function(w) {
            if (seen.has(w)) return;
            seen.add(w);
            if (STOPWORDS_KR.has(w)) return;
            if (mainKw && w.includes(mainKw)) return;
            if (mainKw && mainKw.includes(w) && w.length <= 2) return;
            if (subKw && w === subKw) return;
            freq[w] = (freq[w] || 0) + 1;
        });
    });
    return Object.entries(freq)
        .filter(([, v]) => v >= 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([w]) => w);
}

/**
 * 클러스터의 실제 기사 데이터를 바탕으로 의미 있는 주제명 생성
 */
function generateTopicTitle(mainKw, subKw, articles, rank, startYear) {
    const issues = detectIssueLabel(articles);
    const repValue = extractRepresentativeValue(articles);
    const coTerms = extractCoTerms(articles, mainKw, subKw);

    const issueLabel = issues && issues.length > 0 ? issues[0].label : null;
    const issueLabel2 = issues && issues.length > 1 && issues[1].score > 0 ? issues[1].label : null;
    const coTerm = coTerms.length > 0 ? coTerms[0] : null;
    const coTerm2 = coTerms.length > 1 ? coTerms[1] : null;

    // rank에 따라 표현 방식 다양화 (같은 이슈라도 다르게)
    const ANGLES = [
        // rank 1: 핵심 이슈 + 수치 직접 표현
        () => {
            if (issueLabel && repValue) return `${mainKw} ${issueLabel}(${repValue}) — ${subKw} 관련 취약가구 수혜 실태 분석`;
            if (issueLabel && coTerm) return `${mainKw} ${issueLabel} 기사 ${articles.length}건 — ${subKw}·${coTerm} 계층 영향 집중 분석`;
            if (issueLabel) return `${startYear}년 ${mainKw} ${issueLabel} 동향 — ${subKw} 중심 사각지대 발굴`;
            return `${mainKw} × ${subKw} 연계 동향 분석 (${startYear}년, ${articles.length}건)`;
        },
        // rank 2: 대상 계층 + 수치 중심
        () => {
            if (issueLabel && repValue && coTerm) return `${mainKw} ${subKw} 기준 ${repValue} — ${coTerm} 대상 수혜 격차 및 탈락 가구 분석`;
            if (issueLabel && repValue) return `${mainKw} ${subKw} 기준(${repValue}) 수준별 사각지대 분포 추정`;
            if (coTerm2) return `${mainKw} ${subKw}·${coTerm} 관련 ${coTerm2} 계층 복지 수혜 효과성 검증`;
            return `${mainKw} ${subKw} 관련 복지 사각지대 규모 추정 (${startYear})`;
        },
        // rank 3: 정책 변화 맥락
        () => {
            if (issueLabel2 && repValue) return `${mainKw} ${issueLabel2} 시 ${subKw} 기준(${repValue}) 수급 변동 시뮬레이션`;
            if (issueLabel && coTerm) return `${mainKw} ${issueLabel} — ${coTerm}·${subKw} 연계 수급 자격 변동 모형`;
            if (repValue) return `${mainKw} ${subKw}(${repValue}) 개편에 따른 수급자 규모 변화 예측`;
            return `${mainKw} ${subKw} 동향 기반 정책 효과성 데이터 분석 (${startYear})`;
        },
        // rank 4: 지역/공급 격차 관점
        () => {
            if (issueLabel && coTerm) return `${mainKw} ${subKw}·${coTerm} 지역별 수혜 불균형 및 사각지대 공간 분포 분석`;
            if (issueLabel && repValue) return `${mainKw} ${issueLabel}(${repValue}) 후 ${subKw} 비수급 빈곤가구 진입 경로 분석`;
            return `${mainKw} ${subKw} 관련 지역별 공급 격차 및 취약가구 집중 분포 분석`;
        },
        // rank 5: 행복이음 데이터 연계 관점
        () => {
            if (repValue && coTerm) return `행복이음 원천 데이터 기반 ${mainKw} ${subKw}(${repValue}) × ${coTerm} 교차 분석`;
            if (issueLabel) return `행복이음 연계 ${mainKw} ${subKw} — ${issueLabel} 변수 표준화 및 리스크 지표 설계`;
            return `행복이음 ${mainKw} 데이터 내 ${subKw} 변수 기반 취약가구 발굴 모형 설계`;
        },
    ];

    const fn = ANGLES[(rank - 1) % ANGLES.length];
    return fn();
}

/**
 * 기사 제목들에서 의미 있는 한글 명사 추출 → 빈도 상위 반환
 */
function extractSubKeywords(articles, baseKeyword) {
    const freq = {};
    const base = baseKeyword ? baseKeyword.replace(/\s/g, '') : '';
    articles.forEach(function(a) {
        if (!a.title) return;
        const words = a.title.match(/[가-힣]{2,6}/g) || [];
        words.forEach(function(w) {
            if (STOPWORDS_KR.has(w)) return;
            if (base && w.includes(base)) return;
            if (base && base.includes(w)) return;
            freq[w] = (freq[w] || 0) + 1;
        });
    });
    return Object.entries(freq)
        .filter(([, v]) => v >= 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 30);
}

/**
 * 실제 크롤링 데이터 기반 클러스터링 + 동적 주제명 생성
 */
function clusterIntoTopics(articles, keyword, startYear, endYear) {
    if (!keyword) {
        // 복지 주제 사전 기반 TOP5 — 무키워드 모드
        const scored = WELFARE_TOPICS.map(function(topic) {
            const matched = articles.filter(function(a) {
                return topic.keywords.some(function(kw) {
                    return a.title && a.title.includes(kw);
                });
            });

            // 각 복지 주제에 대해서도 동적 주제명 생성
            const issues = detectIssueLabel(matched);
            const repValue = extractRepresentativeValue(matched);
            const issueLabel = issues && issues.length > 0 ? issues[0].label : null;

            let title;
            if (issueLabel && repValue) {
                title = `${topic.label}: ${issueLabel}(${repValue}) 현황 및 사각지대 분석 (${startYear})`;
            } else if (issueLabel) {
                title = `${topic.label}: ${issueLabel} 동향 기반 취약가구 발굴 분석 (${startYear})`;
            } else {
                title = `${startYear}년 ${topic.label} — 수혜 현황 및 사각지대 효과성 검증`;
            }

            return { title, key: topic.key, count: matched.length, articles: matched };
        });
        scored.sort(function(a, b) { return b.count - a.count; });
        return scored.filter(function(t) { return t.count > 0; }).slice(0, 5);
    }

    // ── 키워드 있을 때: 실제 기사 분석 기반 서브 클러스터링 ──

    const subKws = extractSubKeywords(articles, keyword);

    const clusters = [];
    subKws.slice(0, 10).forEach(function([subKw]) {
        const matched = articles.filter(function(a) {
            return a.title && a.title.includes(subKw);
        });
        if (matched.length >= 2) {
            clusters.push({ subKw, count: matched.length, articles: matched });
        }
    });

    clusters.sort(function(a, b) { return b.count - a.count; });

    if (clusters.length === 0) {
        return [{
            title: `${startYear}년 '${keyword}' 전체 동향 및 복지 데이터 분석`,
            key: keyword,
            count: articles.length,
            articles: articles
        }];
    }

    // 각 클러스터에 대해 실제 기사 내용 기반 동적 주제명 생성
    return clusters.slice(0, 5).map(function(cl, i) {
        const title = generateTopicTitle(keyword, cl.subKw, cl.articles, i + 1, startYear);
        return {
            title: title,
            key: cl.subKw,
            count: cl.count,
            articles: cl.articles
        };
    });
}

// ─────────────────────────────────────────────
// API 엔드포인트
// ─────────────────────────────────────────────

/**
 * POST /api/search
 * body: { source, keyword, startDate, endDate, page, geminiApiKey }
 */
app.post('/api/search', async function (req, res) {
    const { source, keyword, startDate, endDate, page, geminiApiKey } = req.body;
    const pageNum = parseInt(page) || 1;
    const PAGE_SIZE = 10;

    try {
        let allArticles = [];

        if (source === 'mohw') {
            allArticles = await fetchMohwPressReleases(keyword, startDate, endDate, 1);
        } else {
            if (keyword) {
                allArticles = await fetchGoogleNewsRSS(keyword, startDate, endDate);
            } else {
                const keys = ['기초연금', '고독사', '의료급여', '생계급여', '아동복지'];
                const results = await Promise.allSettled(
                    keys.map(function (kw) { return fetchGoogleNewsRSS(kw, startDate, endDate); })
                );
                results.forEach(function (r) {
                    if (r.status === 'fulfilled') allArticles = allArticles.concat(r.value);
                });
            }
        }

        const startYear = startDate ? startDate.split('-')[0] : new Date().getFullYear().toString();
        const endYear = endDate ? endDate.split('-')[0] : new Date().getFullYear().toString();

        // 1단계: 규칙 기반 클러스터링
        let topics = clusterIntoTopics(allArticles, keyword ? keyword.trim() : '', startYear, endYear);

        // 2단계: Gemini Key가 있으면 주제명 의미 분석 고도화
        if (geminiApiKey && geminiApiKey.trim() && topics.length > 0) {
            topics = await enhanceTopicsWithGemini(topics, keyword, geminiApiKey.trim(), startYear);
        }

        const pagedTopics = topics.map(function (topic) {
            const totalCount = topic.articles.length;
            const totalPages = Math.ceil(totalCount / PAGE_SIZE) || 1;
            const start = (pageNum - 1) * PAGE_SIZE;
            const pagedArticles = topic.articles.slice(start, start + PAGE_SIZE);
            return {
                title: topic.title,
                key: topic.key,
                totalCount: totalCount,
                totalPages: totalPages,
                currentPage: pageNum,
                articles: pagedArticles
            };
        });

        res.json({ success: true, topics: pagedTopics, totalArticles: allArticles.length });

    } catch (err) {
        console.error('Search error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * Gemini로 클러스터 주제명 의미 분석 고도화
 */
async function enhanceTopicsWithGemini(topics, keyword, geminiApiKey, startYear) {
    try {
        const clusterSummaries = topics.map(function(t, i) {
            const sampleTitles = (t.articles || []).slice(0, 5)
                .map(function(a) { return a.title; }).join('\n  - ');
            return `[클러스터 ${i+1}] 현재 주제명: "${t.title}"\n  기사 ${(t.articles||[]).length}건 샘플:\n  - ${sampleTitles}`;
        }).join('\n\n');

        const prompt = `당신은 한국 보건복지 데이터 분석 전문가입니다.
아래 ${topics.length}개 뉴스 클러스터의 기사 내용을 바탕으로, 각 클러스터를 대표하는 실무적 데이터 분석 주제명으로 개선해 주세요.

검색 키워드: ${keyword || '(자동 발굴)'}  /  수집 기간: ${startYear}년

${clusterSummaries}

규칙:
- 기사 제목들의 실제 핵심 이슈를 반영한 구체적인 주제명
- "~분석", "~검증", "~추정", "~모형" 등으로 끝나는 실무적 표현
- 구체적 수치(228만원, 2.3% 등)나 대상(독거노인, 경계가구 등) 포함 가능
- 50자 이내

JSON만 답하세요:
{"topics": ["주제명1", "주제명2", "주제명3", "주제명4", "주제명5"]}`;

        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${geminiApiKey}`;
        const geminiRes = await axios.post(geminiUrl, {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 800 }
        }, { timeout: 25000, headers: { 'Content-Type': 'application/json' } });

        const candidate = geminiRes.data.candidates && geminiRes.data.candidates[0];
        const rawText = candidate && candidate.content && candidate.content.parts
            ? candidate.content.parts.map(function(p) { return p.text || ''; }).join('').trim()
            : null;

        if (rawText) {
            const jsonStr = rawText.replace(/^```json\s*/i, '').replace(/\s*```$/m, '').trim();
            const parsed = JSON.parse(jsonStr);
            if (parsed.topics && Array.isArray(parsed.topics)) {
                return topics.map(function(t, i) {
                    return Object.assign({}, t, { title: parsed.topics[i] || t.title });
                });
            }
        }
    } catch(e) {
        console.error('Gemini enhance error:', e.message);
    }
    return topics;
}

/**
 * POST /api/topic-articles
 * body: { source, keyword, startDate, endDate, topicKey, topicIndex, page }
 * 특정 주제의 기사 페이지네이션
 */
app.post('/api/topic-articles', async function (req, res) {
    const { source, keyword, startDate, endDate, topicKey, page } = req.body;
    const pageNum = parseInt(page) || 1;
    const PAGE_SIZE = 10;

    try {
        let articles = [];

        if (source === 'mohw') {
            articles = await fetchMohwPressReleases(topicKey || keyword, startDate, endDate, 1);
        } else {
            articles = await fetchGoogleNewsRSS(topicKey || keyword || '보건복지', startDate, endDate);
        }

        const totalCount = articles.length;
        const totalPages = Math.ceil(totalCount / PAGE_SIZE) || 1;
        const start = (pageNum - 1) * PAGE_SIZE;

        res.json({
            success: true,
            articles: articles.slice(start, start + PAGE_SIZE),
            totalCount,
            totalPages,
            currentPage: pageNum
        });

    } catch (err) {
        console.error('Topic articles error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/health
 */
app.get('/api/health', function (req, res) {
    res.json({ status: 'ok', time: new Date().toISOString() });
});

// ─────────────────────────────────────────────
// RAG 파이프라인: 지침서 디렉토리 관리
// ─────────────────────────────────────────────

const DOCS_DIR = path.join(__dirname, 'welfare_docs');

/** welfare_docs/ 아래 지원 확장자 목록 */
function listDocFiles() {
    if (!fs.existsSync(DOCS_DIR)) return [];
    return fs.readdirSync(DOCS_DIR).filter(function(f) {
        return /\.(txt|md|pdf)$/i.test(f);
    });
}

/**
 * 파일에서 전체 텍스트 추출
 * txt/md → 직접 읽기, pdf → pdf-parse
 */
async function extractFileText(filename) {
    const filepath = path.join(DOCS_DIR, filename);
    const ext = path.extname(filename).toLowerCase();

    if (ext === '.pdf') {
        const buf = fs.readFileSync(filepath);
        const data = await pdfParse(buf);
        return data.text;
    } else {
        return fs.readFileSync(filepath, 'utf-8');
    }
}

/**
 * 텍스트를 단락 단위로 청크 분할 (빈 줄 기준, 최대 600자)
 */
function chunkText(text, maxChunkLen) {
    maxChunkLen = maxChunkLen || 600;
    const raw = text.split(/\n{2,}/);
    const chunks = [];
    let buf = '';
    raw.forEach(function(para) {
        const p = para.trim();
        if (!p) return;
        if (buf.length + p.length > maxChunkLen && buf.length > 0) {
            chunks.push(buf.trim());
            buf = p;
        } else {
            buf = buf ? buf + '\n' + p : p;
        }
    });
    if (buf.trim()) chunks.push(buf.trim());
    return chunks;
}

/**
 * 쿼리 키워드들과 청크 간 단순 TF 스코어링
 * (진짜 임베딩 없이 키워드 매칭으로 관련도 산출)
 */
function scoreChunk(chunk, queryTerms) {
    const lower = chunk.toLowerCase();
    let score = 0;
    queryTerms.forEach(function(term) {
        const t = term.toLowerCase();
        let idx = 0;
        while ((idx = lower.indexOf(t, idx)) !== -1) {
            score++;
            idx += t.length;
        }
    });
    return score;
}

/**
 * 파일명에서 관련도 점수 산출 (파일명 자체에 키워드 포함 여부)
 */
function scoreFilename(filename, queryTerms) {
    const lower = filename.toLowerCase();
    return queryTerms.filter(function(t) { return lower.includes(t.toLowerCase()); }).length;
}

// ─────────────────────────────────────────────
// GET /api/docs  →  지침서 파일 목록 반환
// ─────────────────────────────────────────────
app.get('/api/docs', function(req, res) {
    try {
        const files = listDocFiles();
        res.json({ success: true, files: files });
    } catch(e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// ─────────────────────────────────────────────
// POST /api/match-docs
// body: { topicTitle, topicKey, articleTitles[] }
// → 관련도 높은 파일 TOP3 + 각 파일의 관련 청크 TOP5 반환
// ─────────────────────────────────────────────
app.post('/api/match-docs', async function(req, res) {
    const { topicTitle, topicKey, articleTitles } = req.body;

    // ── queryTerms 구성 (버그 수정: 불용어 제거 후 0개 방지) ──
    // 1) 불용어 필터 통과한 일반 명사
    const rawQuery = [topicTitle || '', topicKey || ''].concat(articleTitles || []).join(' ');
    const filtered = Array.from(new Set(
        (rawQuery.match(/[가-힣]{2,}/g) || [])
            .filter(function(w) { return !STOPWORDS_KR.has(w); })
    )).slice(0, 20);

    // 2) 불용어 필터 후 결과가 적으면 topicKey 자체를 강제 포함
    const mustHave = [];
    if (topicKey && topicKey.trim()) mustHave.push(topicKey.trim());
    // topicTitle에서 2글자 이상 한글 단어를 불용어 무시하고 최대 5개 추출
    const titleWords = (topicTitle || '').match(/[가-힣]{2,}/g) || [];
    titleWords.slice(0, 5).forEach(function(w) { mustHave.push(w); });

    const queryTerms = Array.from(new Set(mustHave.concat(filtered))).slice(0, 25);

    const files = listDocFiles();
    if (files.length === 0) {
        return res.json({ success: true, matches: [], queryTerms: queryTerms, message: 'welfare_docs/ 폴더에 파일이 없습니다.' });
    }

    try {
        const results = await Promise.all(files.map(async function(filename) {
            const text = await extractFileText(filename);
            const chunks = chunkText(text);
            const scored = chunks.map(function(c, i) {
                return { idx: i, chunk: c, score: scoreChunk(c, queryTerms) };
            }).filter(function(x) { return x.score > 0; })
              .sort(function(a, b) { return b.score - a.score; })
              .slice(0, 5);

            // 파일명 매칭 가중치 (파일명에 키워드 포함 시 점수 3배)
            const fileScore = scored.reduce(function(s, x) { return s + x.score; }, 0)
                            + scoreFilename(filename, queryTerms) * 3;

            return {
                filename: filename,
                fileScore: fileScore,
                topChunks: scored.map(function(x) { return x.chunk; })
            };
        }));

        // 파일 점수 기준 정렬, 점수 있는 것만
        const matched = results
            .filter(function(r) { return r.fileScore > 0; })
            .sort(function(a, b) { return b.fileScore - a.fileScore; })
            .slice(0, 3);

        res.json({ success: true, matches: matched, queryTerms: queryTerms });
    } catch(e) {
        console.error('match-docs error:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// ─────────────────────────────────────────────
// POST /api/generate-plan
// body: {
//   topicTitle, topicKey,
//   articleTitles[],    // 수집 기사 제목 목록
//   docChunks[],        // match-docs에서 가져온 관련 청크들
//   docNames[],         // 매칭된 문서 파일명
//   geminiApiKey,       // 사용자가 입력한 Gemini API Key (없으면 mock)
//   startDate, endDate
// }
// ─────────────────────────────────────────────
app.post('/api/generate-plan', async function(req, res) {
    const {
        topicTitle, topicKey,
        articleTitles = [],
        docChunks = [],
        docNames = [],
        geminiApiKey,
        startDate, endDate
    } = req.body;

    const year = startDate ? startDate.split('-')[0] : new Date().getFullYear();

    // ── 실제 기획서 양식 기반 프롬프트 ──
    const articleSample = articleTitles.slice(0, 15).map(function(t, i) {
        return `${i+1}. ${t}`;
    }).join('\n');

    const docContext = docChunks.length > 0
        ? docChunks.slice(0, 8).map(function(c, i) {
            return `[규정 ${i+1}]\n${c}`;
          }).join('\n\n')
        : '(매칭된 지침서 없음)';

    const docNameStr = docNames.length > 0 ? docNames.join(', ') : '(없음)';

    const prompt = `당신은 한국사회보장정보원 소속 데이터 분석 전문가입니다.
아래 수집 기사 동향과 복지부 지침서 규정을 바탕으로, 실무 데이터 분석 기획서를 작성하세요.

【수집된 뉴스 기사 동향 (${articleTitles.length}건 중 샘플)】
${articleSample}

【관련 복지부 지침서 규정】
참조 문서: ${docNameStr}

${docContext}

---

위 정보를 바탕으로 아래의 정확한 섹션 구조를 준수하여 한국어 분석 기획서를 작성하세요.
각 섹션은 실제 기사 동향, 지침서 수치·기준, 행복이음 변수명을 최대한 구체적으로 반영해야 합니다.

출력 형식(반드시 이 구조 그대로):

제목(가칭)
[수집 기사와 지침서 내용을 반영한 구체적인 분석 주제 제목]

배경 및 필요성
○ [관련 제도의 사회적 맥락과 정책 배경 — 지침서 근거 포함]
○ [행정데이터 축적 현황과 분석 필요성]
○ [수집된 기사 동향에서 드러난 현장 이슈 — 구체적 수치·사례 포함]
○ [분석을 통해 해결해야 할 정책적 과제]

목적 및 방향성
○ [분석 목적 1]
○ [분석 목적 2]
○ [분석 목적 3]
○ [분석 목적 4]

분석내용 및 방법
가. 분석대상
○ [분석 대상 시스템 및 데이터]
○ 분석기간: [적절한 기간]

나. 주요 분석내용
 - [분석 주제 대분류 1]
   - [세부 항목]
   - [세부 항목]
 - [분석 주제 대분류 2]
   - [세부 항목]
   - [세부 항목]

다. 분석방법
○ 기술통계 분석
 - [구체적 방법]
 - [구체적 방법]
○ [추가 분석 방법]
 - [구체적 방법]

필요 데이터
구분	주요 항목
[데이터 구분 1]	[항목들]
[데이터 구분 2]	[항목들]
[데이터 구분 3]	[항목들]
[데이터 구분 4]	[항목들]
[데이터 구분 5]	[항목들]
[데이터 구분 6]	[항목들]

예상 분석 기간
3개월`;

    // ── Gemini API 호출 ──
    if (geminiApiKey && geminiApiKey.trim()) {
        try {
            const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${geminiApiKey.trim()}`;
            const geminiBody = {
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: {
                    temperature: 0.65,
                    maxOutputTokens: 4096,
                }
            };

            const geminiRes = await axios.post(geminiUrl, geminiBody, {
                timeout: 60000,
                headers: { 'Content-Type': 'application/json' }
            });

            const candidate = geminiRes.data.candidates && geminiRes.data.candidates[0];
            const text = candidate && candidate.content && candidate.content.parts
                ? candidate.content.parts.map(function(p) { return p.text || ''; }).join('')
                : null;

            if (text) {
                return res.json({ success: true, plan: text, source: 'gemini-1.5-flash' });
            }
        } catch(e) {
            console.error('Gemini API error:', e.response ? JSON.stringify(e.response.data) : e.message);
        }
    }

    // ── 템플릿 기획서 (API Key 없거나 실패 시) ──
    const mockPlan = buildMockPlan(topicTitle, topicKey, articleTitles, docChunks, docNames, year, startDate, endDate);
    res.json({ success: true, plan: mockPlan, source: 'template' });
});

/**
 * 실제 기획서 양식 기반 템플릿 생성
 * 구조: 제목 / 배경 및 필요성 / 목적 및 방향성 / 분석내용 및 방법(가나다) / 필요 데이터(표) / 예상 분석 기간
 */
function buildMockPlan(topicTitle, topicKey, articleTitles, docChunks, docNames, year, startDate, endDate) {
    const docRef = docNames.length > 0 ? docNames.join(', ') : '미매칭';

    // 기사에서 이슈 감지
    const allTitles = articleTitles.join(' ');
    const hasIncrease  = /인상|상향|확대|증가|올라/.test(allTitles);
    const hasDecrease  = /인하|축소|감소|탈락|제외/.test(allTitles);
    const hasCriteria  = /기준|선정|소득인정|소득하위|중위소득/.test(allTitles);
    const hasBlindspt  = /사각지대|비수급|누락|발굴/.test(allTitles);
    const hasChange    = /개편|개정|개선|변경|조정/.test(allTitles);

    // 기사 샘플 (배경 근거용)
    const topArticles = articleTitles.slice(0, 6).map(function(t) { return `  - ${t}`; }).join('\n');

    // 관련 규정에서 핵심 수치 추출
    const chunkAll = docChunks.join(' ');
    const numMatch = chunkAll.match(/\d[\d,.]*(?:만원|억원|%|점|회)/g) || [];
    const keyNums = Array.from(new Set(numMatch)).slice(0, 4).join(', ');

    // 지침서에서 변수명 추출 (대문자+언더스코어 패턴)
    const varMatch = chunkAll.match(/[A-Z][A-Z0-9_]{3,}/g) || [];
    const keyVars = Array.from(new Set(varMatch)).slice(0, 8);

    // 분석 대상 시스템명 추론
    const sysName = /행복이음|사회복지통합/.test(chunkAll) ? '행복e음(사회복지통합관리망)' : '한국사회보장정보원 행복이음 시스템';

    // 기간
    const period = startDate && endDate ? `${startDate} ~ ${endDate}` : `최근 3~5개년`;

    // 필요 데이터 행: 지침서 청크에서 감지된 항목 + 주제 키워드 기반
    const dataRows = buildDataRows(topicKey, chunkAll, keyVars);

    // 분석 방법 추론
    const methods = buildAnalysisMethods(topicKey, allTitles);

    return `※ 참조 지침서: ${docRef}
※ 수집 기사 ${articleTitles.length}건 기반 자동 생성 (Gemini API Key 입력 시 AI가 직접 작성)

제목(가칭)
${topicTitle}

배경 및 필요성
○ '${topicKey}' 관련 복지제도는 저소득 취약계층의 생활안정을 위한 핵심 공공부조 제도로서, 수급자격 기준 및 급여 수준에 대한 지속적인 점검이 요구됨.
○ ${sysName} 구축 이후 수급자의 자격정보·소득·재산·급여 정보 등 행정데이터가 체계적으로 축적되고 있어 실증적 분석 근거자료 활용 가능성이 높아짐.${keyNums ? `\n○ 관련 지침서(${docRef})에 따르면 ${keyNums} 등 핵심 기준이 운영되고 있으며, 이에 해당하는 경계 가구에 대한 세밀한 분석이 필요함.` : ''}
○ ${year}년 수집된 뉴스 ${articleTitles.length}건 분석 결과, 주요 동향:
${topArticles}
○ ${hasBlindspt ? '수급 사각지대 발굴 및 비수급 빈곤층 규모 추정에 대한 사회적 요구가 증가하고 있으며,' : hasChange ? '제도 개편·기준 변경에 따른 수급자격 변동 양상의 실증 분석이 필요하며,'  : `'${topicKey}' 관련 제도 운영 현황에 대한 데이터 기반 실증 분석이 필요하며,`} 이를 통해 정책 개선 및 맞춤형 지원 방안 마련을 위한 근거자료 확보가 필요함.

목적 및 방향성
○ ${topicKey} 관련 수급가구 및 수급자의 현황과 변동 추이를 파악한다.
○ ${hasCriteria ? '소득인정액 기준 경계 가구의 수급 진입·탈락 패턴을 분류하고 유형별 특성을 분석한다.' : `수급자격 변동 유형(신규, 유지, 중지, 재진입 등)을 분류하고 유형별 특성을 분석한다.`}
○ ${hasIncrease || hasDecrease ? '급여 수준 변화 및 제도 개편 전후 소득·재산 변화 추이를 분석하여 주요 영향요인을 도출한다.' : '수급자격 변동 전후 소득·재산 변화 추이를 분석하여 주요 영향요인을 도출한다.'}
○ 분석 결과를 기반으로 ${hasBlindspt ? '복지 사각지대 해소 및 수급 안정성 제고' : '수급 안정성 제고 및 탈수급 지원'} 정책 방향을 제시한다.

분석내용 및 방법
가. 분석대상
○ ${sysName}에 등록된 ${topicKey} 관련 수급가구 및 수급자
○ 분석기간: ${period}

나. 주요 분석내용
 - 수급자 및 수급가구 현황 분석
   - 연도별 수급자 수 변화
   - 성별, 연령별, 가구유형별 현황
   - 가구규모 및 보장기간 분석
 - 수급자격 변동 현황 분석
   - 신규 진입·유지·중지·재진입 유형별 규모 및 비율
   - 변동 사유(소득 증가, 재산 변동, 부양의무자 변동 등) 분석
 - ${topicKey} 관련 소득·재산 변화 추이 분석
   - 수급자격 변동 전후 소득인정액 변화
   - 근로소득·재산소득·이전소득 구성 변화

다. 분석방법
${methods}

필요 데이터
${dataRows}

예상 분석 기간
3개월`;
}

/**
 * 주제와 지침서 내용 기반으로 필요 데이터 표 행 생성
 */
function buildDataRows(topicKey, chunkAll, keyVars) {
    // 기본 행 구성
    const rows = [
        { label: '수급자 정보',    items: '성별, 연령, 장애여부, 가구주 여부' },
        { label: '가구 정보',      items: '가구원 수, 가구유형, 세대유형' },
        { label: '수급자격 정보',  items: '책정일, 중지일, 중지사유, 급여종류' },
        { label: '소득 정보',      items: '근로소득, 사업소득, 재산소득, 공적이전소득, 사적이전소득' },
        { label: '재산 정보',      items: '금융재산, 일반재산, 자동차재산' },
        { label: '급여 정보',      items: '생계급여, 의료급여, 주거급여, 교육급여' },
    ];

    // 지침서에서 추출된 변수가 있으면 행복이음 변수 행 추가
    if (keyVars.length > 0) {
        rows.push({ label: '행복이음 연계변수', items: keyVars.join(', ') });
    }

    // 헤더 포함 표 생성
    const header = '구분\t주요 항목';
    const separator = '─'.repeat(40);
    return header + '\n' + rows.map(function(r) {
        return r.label + '\t' + r.items;
    }).join('\n');
}

/**
 * 주제와 기사 동향 기반으로 분석방법 섹션 생성
 */
function buildAnalysisMethods(topicKey, allTitles) {
    const hasTrend    = /추이|변화|변동|연도별|월별/.test(allTitles);
    const hasRegion   = /지역|광역|시군구|지자체|읍면동/.test(allTitles);
    const hasPredict  = /예측|전망|시뮬레이션|모형|모델/.test(allTitles);

    let methods = `○ 기술통계 분석
 - 빈도분석
 - 교차분석
 - 평균 비교`;

    if (hasTrend) {
        methods += `\n○ 종단분석
 - 월별·연도별 소득 추이 분석
 - 수급자격 변동 경로 분석`;
    }

    if (hasRegion) {
        methods += `\n○ 공간통계 분석
 - 지역별 수혜 불균형 지수 산출
 - 사각지대 밀집 구역 시각화`;
    }

    if (hasPredict) {
        methods += `\n○ 예측 모형
 - 로지스틱 회귀 (수급 탈락 예측)
 - 군집 분석 (취약가구 유형 분류)`;
    }

    if (!hasTrend && !hasRegion && !hasPredict) {
        methods += `\n○ 종단분석
 - 월별·연도별 소득 추이 분석
 - 수급자격 변동 경로 분석`;
    }

    return methods;
}

// ─────────────────────────────────────────────
// 기본 HTML 서빙
// ─────────────────────────────────────────────
app.get('/', function (req, res) {
    res.sendFile(path.join(__dirname, '보고서_보건복지_분석지원_시스템-v2.9.html'));
});

app.listen(PORT, function () {
    console.log('');
    console.log('========================================');
    console.log(' 보건복지 분석 지원 시스템 서버 v2.9');
    console.log('========================================');
    console.log(' URL: http://localhost:' + PORT);
    console.log(' 브라우저에서 위 주소를 열어 사용하세요');
    console.log('========================================');
    console.log('');
});
