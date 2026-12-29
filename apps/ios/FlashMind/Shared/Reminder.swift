import SwiftUI
import UserNotifications

struct Reminder: View {
    private static let identifier = "flashmind.daily.review"
    @State private var enabled = false
    @State private var time = Calendar.current.date(bySettingHour: 20, minute: 0, second: 0, of: Date()) ?? Date()
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Toggle("每日學習提醒", isOn: Binding(get: { enabled }, set: { value in
                Task { await change(to: value, at: time) }
            }))
            if enabled {
                DatePicker("提醒時間", selection: Binding(get: { time }, set: { value in
                    Task { await change(to: true, at: value) }
                }), displayedComponents: .hourAndMinute)
            }
            if let error {
                Text(error).font(.footnote).foregroundStyle(.secondary)
                if let settings = URL(string: UIApplication.openSettingsURLString) { Link("開啟系統設定", destination: settings) }
            }
        }
        .disabled(busy)
        .task {
            let requests = await UNUserNotificationCenter.current().pendingNotificationRequests()
            let item = requests.first { $0.identifier == Self.identifier }
            if let trigger = item?.trigger as? UNCalendarNotificationTrigger, let next = trigger.nextTriggerDate() {
                time = next
                enabled = true
            }
        }
    }

    private func change(to value: Bool, at date: Date) async {
        guard !busy else { return }
        let center = UNUserNotificationCenter.current()
        busy = true
        defer { busy = false }
        error = nil
        if !value {
            center.removePendingNotificationRequests(withIdentifiers: [Self.identifier])
            enabled = false
            return
        }
        do {
            guard try await center.requestAuthorization(options: [.alert, .sound]) else {
                throw AppError("請允許通知，才能在每天指定時間收到提醒。")
            }
            let content = UNMutableNotificationContent()
            content.title = "FlashMind"
            content.body = "今天也來練習幾張單字卡吧。"
            content.sound = .default
            let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
            let trigger = UNCalendarNotificationTrigger(dateMatching: parts, repeats: true)
            try await center.add(UNNotificationRequest(identifier: Self.identifier, content: content, trigger: trigger))
            time = date
            enabled = true
        } catch { self.error = error.displayMessage }
    }
}
