import SwiftUI

struct TodayPanel: View {
    let decks: [Deck]
    let study: (Deck) -> Void
    private var studied: Int { decks.reduce(0) { $0 + $1.studied } }
    private var due: Int { decks.reduce(0) { $0 + $1.due } }
    private var fresh: Int { decks.reduce(0) { $0 + $1.fresh } }
    private var next: Deck? { decks.first { $0.due > 0 } ?? decks.first { $0.fresh > 0 } }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 8) {
                    #if os(iOS) || os(macOS)
                    Text(Date.now, format: .dateTime.month().day().weekday(.wide))
                        .font(.subheadline.weight(.medium)).foregroundStyle(Color.aqua)
                    #else
                    Text("今日進度").font(.subheadline).foregroundStyle(Color.aqua)
                    #endif
                    Text(due + fresh > 0 ? "今天還有 \(due + fresh) 張" : (studied > 0 ? "今日進度完成" : "今天，慢慢來"))
                        .font(.system(.title2, design: .rounded, weight: .bold))
                        #if os(iOS) || os(macOS)
                        .contentTransition(.numericText())
                        #endif
                    Text("複習 \(due)  ·  新卡 \(fresh)").font(.subheadline).foregroundStyle(.white.opacity(0.82))
                }
                Spacer(minLength: 0)
                ZStack {
                    Circle().stroke(.white.opacity(0.14), lineWidth: 8)
                    Circle().trim(from: 0, to: CGFloat(studied) / CGFloat(max(1, studied + due + fresh)))
                        .stroke(Color.aqua, style: StrokeStyle(lineWidth: 8, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                    VStack(spacing: 0) {
                        Text("\(studied)").font(.title.bold().monospacedDigit()).lineLimit(1).minimumScaleFactor(0.5)
                        Text("已學").font(.caption)
                    }.padding(8)
                }
                .frame(width: 86, height: 86).accessibilityElement(children: .ignore)
                .accessibilityLabel("今天已學 \(studied) 張")
            }
            if let next {
                Button { study(next) } label: {
                    HStack {
                        StudySymbol(name: "play.fill", fallback: "▶").font(.footnote)
                        Text("開始學習").bold()
                        Spacer()
                        Text(next.name).font(.subheadline).lineLimit(1)
                        StudySymbol(name: "chevron.right", fallback: "›").font(.caption.bold())
                    }
                    .padding(14).foregroundStyle(Color.ink)
                    .background(Color.aqua, in: RoundedRectangle(cornerRadius: 15))
                }.accessibilityIdentifier("today-study")
            }
        }
        .padding(22).foregroundStyle(.white)
        .background {
            LinearGradient(colors: [.ink, Color(red: 0.04, green: 0.31, blue: 0.41)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
                .overlay {
                    ZStack {
                        ForEach(0..<4, id: \.self) { n in
                            Circle().stroke(.white.opacity(0.06), lineWidth: 1)
                                .frame(width: CGFloat(210 + n * 30)).offset(x: 145, y: -82)
                        }
                    }.allowsHitTesting(false)
                }.clipShape(RoundedRectangle(cornerRadius: 26))
        }
    }
}

struct DeckTile: View {
    let deck: Deck
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                StudySymbol(name: deck.enableReverse ? "arrow.left.arrow.right" : "rectangle.stack.fill",
                            fallback: deck.enableReverse ? "⇄" : "≡")
                    .foregroundStyle(Color.ocean).frame(width: 44, height: 44)
                    .background(Color.ocean.opacity(0.12), in: RoundedRectangle(cornerRadius: 13))
                VStack(alignment: .leading, spacing: 4) {
                    Text(deck.name).font(.headline).lineLimit(2)
                    Text("已學 \(deck.completedCount) / \(deck.totalCount) 張").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                StudySymbol(name: "chevron.right", fallback: "›").font(.caption.bold()).foregroundStyle(.tertiary)
            }
            ProgressView(value: Double(deck.completedCount), total: Double(max(1, deck.totalCount)))
            HStack {
                Text("複習 \(deck.due)").foregroundStyle(Color.ocean)
                Text("新卡 \(deck.fresh)").foregroundStyle(.secondary)
                Spacer()
                if deck.pending == 0 && deck.totalCount > 0 {
                    Label("已完成", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                }
            }.font(.subheadline.weight(.medium))
        }
        .padding(18).background(Color.panel, in: RoundedRectangle(cornerRadius: 21))
    }
}
