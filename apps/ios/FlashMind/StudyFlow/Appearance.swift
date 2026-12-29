import SwiftUI

extension Color {
    #if os(iOS)
    static let ocean = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.30, green: 0.80, blue: 0.95, alpha: 1)
            : UIColor(red: 0.00, green: 0.40, blue: 0.58, alpha: 1)
    })
    static let surface = Color(uiColor: .systemGroupedBackground)
    static let panel = Color(uiColor: .secondarySystemGroupedBackground)
    #else
    static let ocean = Color(red: 0, green: 0.40, blue: 0.58)
    static let surface = Color(red: 0.95, green: 0.95, blue: 0.97)
    static let panel = Color.white
    #endif
    static let ink = Color(red: 0.05, green: 0.15, blue: 0.23)
    static let aqua = Color(red: 0.30, green: 0.88, blue: 0.94)
}

// 雲端 SwiftUI 預覽可能沒有 SF Symbols。保留文字操作提示與原生圖示。
struct StudySymbol: View {
    let name: String
    let fallback: String

    var body: some View {
        #if os(iOS) || os(macOS)
        Image(systemName: name)
        #else
        Text(fallback)
        #endif
    }
}

struct BoltStack: View {
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 15).fill(Color.ocean.opacity(0.26))
                .rotationEffect(.degrees(-14)).offset(x: -6, y: 2)
            RoundedRectangle(cornerRadius: 15).fill(LinearGradient(colors: [.ink, Color(red: 0.06, green: 0.32, blue: 0.46)],
                                                                  startPoint: .bottom, endPoint: .topTrailing))
                .overlay { RoundedRectangle(cornerRadius: 15).strokeBorder(.cyan.opacity(0.65)) }
            StudySymbol(name: "bolt.fill", fallback: "ϟ")
                .font(.system(size: 39, weight: .bold)).foregroundStyle(Color.aqua)
        }
        .padding(6).rotationEffect(.degrees(7)).accessibilityHidden(true)
    }
}

struct PrimaryAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .frame(maxWidth: .infinity, minHeight: 50)
            .foregroundStyle(.white)
            .background(Color(red: 0, green: 0.40, blue: 0.59), in: RoundedRectangle(cornerRadius: 16))
            .opacity(enabled ? (configuration.isPressed ? 0.75 : 1) : 0.45)
    }
}

extension View {
    func inputPanel() -> some View {
        padding(.horizontal).frame(minHeight: 54)
            .background(Color.panel, in: RoundedRectangle(cornerRadius: 15))
            .overlay { RoundedRectangle(cornerRadius: 15).strokeBorder(.secondary.opacity(0.18)) }
    }
}
