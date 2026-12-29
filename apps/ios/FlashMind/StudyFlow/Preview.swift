import SwiftUI
#if os(macOS)
import AppKit
#endif

// 雲端與 Mac 只編譯 StudyFlow 目錄。完整專案的唯一入口仍是 FlashMindApp。
#if !FLASHMIND_APP
@main
struct FlashMindPreviewApp: App {
    var body: some Scene {
        #if os(macOS)
        WindowGroup("FlashMind") {
            FlashMindPreview()
                .frame(minWidth: 320, minHeight: 480)
                .preferredColorScheme(.light)
                .toggleStyle(.switch)
                .buttonStyle(.borderless)
                .onAppear {
                    // 從終端機啟動的執行檔沒有 App 套件，需讓視窗能接收鍵盤與滑鼠操作。
                    NSApplication.shared.setActivationPolicy(.regular)
                    NSApplication.shared.activate()
                }
        }
        .defaultSize(width: 393, height: 760)
        #else
        WindowGroup { FlashMindPreview() }
        #endif
    }
}
#endif

#if DEBUG || !FLASHMIND_APP
// 所有學習狀態僅存在這個預覽裡。正式 App 會等待伺服器確認評分。
struct PreviewStudy {
    var queue = ReviewQueue(cards: [
        StudyCard(
            id: "trip", front: "itinerary", note: "常見搭配 travel itinerary",
            meanings: [Meaning(zhMeaning: "行程表", enExample: "Could you send me the itinerary?",
                               zhExample: "可以把行程表寄給我嗎？")],
            direction: .forward, isNew: false
        ),
        StudyCard(
            id: "pass", front: "boarding pass", note: "常見搭配 digital boarding pass",
            meanings: [Meaning(zhMeaning: "登機證", enExample: "May I see your boarding pass?",
                               zhExample: "可以讓我看一下你的登機證嗎？")],
            direction: .reverse, isNew: true
        ),
        StudyCard(
            id: "stay", front: "reservation", note: nil,
            meanings: [Meaning(zhMeaning: "預約、訂位", enExample: "I have a reservation under Lin.",
                               zhExample: "我用林這個姓氏訂了房間。")],
            direction: .forward, isNew: true
        )
    ])

    var deck: Deck {
        let remaining = queue.cards.dropFirst(queue.completed)
        let fresh = remaining.filter { $0.isNew }.count
        let reviews = remaining.count - fresh + queue.retryCount
        let studied = queue.cards.count - reviews - fresh
        let newStudied = queue.cards.filter { $0.isNew }.count - fresh
        return Deck(id: "travel", name: "旅行英語", newCount: fresh, reviewCount: reviews,
                    totalCount: 80, completedCount: 62 + studied, enableReverse: true,
                    dailyNewCards: 20, dailyReviewCards: 100, todayNewStudied: 2 + newStudied,
                    todayReviewStudied: 3 + studied - newStudied)
    }

    mutating func submit(_ rating: Rating) {
        if let request = queue.begin(rating) { queue.confirm(request) }
    }
}

struct FlashMindPreview: View {
    private enum Page { case login, today, study }
    @State private var page: Page = .login
    @State private var remember = false
    @State private var sample = PreviewStudy()

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("離線預覽").font(.caption.bold()).foregroundStyle(Color.ocean)
                Spacer()
                if page == .study {
                    Text(sample.deck.name).font(.headline)
                    Spacer()
                    Button("結束") { page = .today }
                } else if page == .today {
                    Button("回到登入") {
                        page = .login
                        remember = false
                        sample = PreviewStudy()
                    }
                }
            }
            .padding(.horizontal, 18).frame(minHeight: 48)
            switch page {
            case .login:
                LoginPage {
                    SignInForm(remember: $remember, busy: false, ready: true, submit: { page = .today }) {
                        Text("sample@example.invalid").frame(maxWidth: .infinity, alignment: .leading).inputPanel()
                        Text("••••••••").frame(maxWidth: .infinity, alignment: .leading).inputPanel()
                    } options: {
                        Text("使用範例帳號。直接點登入，不會儲存任何資料。")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
            case .today:
                today
            case .study:
                if let card = sample.queue.current {
                    ReviewRound(card: card, queue: $sample.queue, generating: false, audioWarning: nil,
                                submit: { sample.submit($0) }) { _, _ in
                        EmptyView()
                    } extra: {
                        EmptyView()
                    }
                } else {
                    RoundSummary(queue: sample.queue, next: { sample = PreviewStudy() },
                                 close: { page = .today })
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Color.surface.ignoresSafeArea())
        .tint(.ocean)
    }

    private var today: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("FlashMind").font(.largeTitle.bold())
                TodayPanel(decks: [sample.deck]) { _ in page = .study }
                Text("我的牌組").font(.title3.bold()).padding(.top, 10)
                Button { page = .study } label: { DeckTile(deck: sample.deck) }
                    .buttonStyle(.plain)
                Button("重設預覽進度") { sample = PreviewStudy() }
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
            .padding(18).frame(maxWidth: 700).frame(maxWidth: .infinity)
        }
    }
}
#endif
