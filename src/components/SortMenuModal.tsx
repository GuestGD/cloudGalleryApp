import { Ionicons } from "@expo/vector-icons";
import React from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";

export type SortField = "date" | "size" | "name";
export type SortDirection = "asc" | "desc";

export interface SortAnchor {
  top: number;
  right: number;
}

export interface SortMenuModalProps {
  visible: boolean;
  anchor: SortAnchor | null;
  sortField: SortField;
  sortDir: SortDirection;
  onChangeSort: (field: SortField, dir: SortDirection) => void;
  onClose: () => void;
}

const FIELD_ITEMS: {
  key: SortField;
  label: string;
  icon: "time-outline" | "layers-outline" | "text-outline";
}[] = [
  { key: "date", label: "Дата", icon: "time-outline" },
  { key: "size", label: "Размер", icon: "layers-outline" },
  { key: "name", label: "Имя", icon: "text-outline" },
];

const DIRECTION_OPTIONS: Record<
  SortField,
  { dir: SortDirection; label: string; icon: "arrow-down" | "arrow-up" }[]
> = {
  date: [
    { dir: "desc", label: "От новых к старым", icon: "arrow-down" },
    { dir: "asc", label: "От старых к новым", icon: "arrow-up" },
  ],
  size: [
    { dir: "desc", label: "От большего к меньшему", icon: "arrow-down" },
    { dir: "asc", label: "От меньшего к большему", icon: "arrow-up" },
  ],
  name: [
    { dir: "asc", label: "От А к Я (A → Z)", icon: "arrow-up" },
    { dir: "desc", label: "От Я к А (Z → A)", icon: "arrow-down" },
  ],
};

export function defaultDirectionForField(field: SortField): SortDirection {
  return field === "name" ? "asc" : "desc";
}

export function formatSortButtonLabel(field: SortField): string {
  if (field === "size") return "Размер";
  if (field === "name") return "Имя";
  return "Дата";
}

export default function SortMenuModal({
  visible,
  anchor,
  sortField,
  sortDir,
  onChangeSort,
  onClose,
}: SortMenuModalProps) {
  const dirOptions = DIRECTION_OPTIONS[sortField];

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View style={styles.overlay}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        {anchor ? (
          <View
            style={[
              styles.menu,
              { top: anchor.top, right: anchor.right },
            ]}
          >
            <View style={styles.header}>
              <Text style={styles.sectionTitle}>Сортировать по</Text>
              <Pressable onPress={onClose} hitSlop={8} style={styles.closeBtn}>
                <Ionicons name="close" size={16} color="#8a96a8" />
              </Pressable>
            </View>

            {FIELD_ITEMS.map((item) => {
              const active = item.key === sortField;
              return (
                <Pressable
                  key={item.key}
                  style={[styles.row, active && styles.rowActive]}
                  onPress={() => {
                    const nextDir = active
                      ? sortDir
                      : defaultDirectionForField(item.key);
                    onChangeSort(item.key, nextDir);
                  }}
                >
                  <Ionicons
                    name={item.icon}
                    size={16}
                    color={active ? "#4ea1ff" : "#a5b1c2"}
                  />
                  <Text
                    style={[styles.rowText, active && styles.rowTextActive]}
                  >
                    {item.label}
                  </Text>
                  {active ? (
                    <Ionicons name="checkmark" size={16} color="#4ea1ff" />
                  ) : null}
                </Pressable>
              );
            })}

            <View style={styles.divider} />
            <Text style={styles.sectionTitle}>Направление</Text>

            {dirOptions.map((opt) => {
              const active = opt.dir === sortDir;
              return (
                <Pressable
                  key={opt.dir}
                  style={[styles.row, active && styles.rowActive]}
                  onPress={() => {
                    onChangeSort(sortField, opt.dir);
                    onClose();
                  }}
                >
                  <Ionicons
                    name={opt.icon}
                    size={16}
                    color={active ? "#4ea1ff" : "#a5b1c2"}
                  />
                  <Text
                    style={[styles.rowText, active && styles.rowTextActive]}
                  >
                    {opt.label}
                  </Text>
                  {active ? (
                    <Ionicons name="checkmark" size={16} color="#4ea1ff" />
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  menu: {
    position: "absolute",
    backgroundColor: "#161c26",
    borderWidth: 1,
    borderColor: "#263040",
    borderRadius: 12,
    minWidth: 235,
    maxWidth: 290,
    paddingVertical: 8,
    elevation: 10,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 8,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingRight: 10,
  },
  closeBtn: {
    padding: 4,
  },
  sectionTitle: {
    color: "#8a96a8",
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.4,
    paddingHorizontal: 14,
    paddingVertical: 5,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  rowActive: {
    backgroundColor: "rgba(78, 161, 255, 0.12)",
  },
  rowText: {
    flex: 1,
    color: "#e1e7ef",
    fontSize: 14,
  },
  rowTextActive: {
    color: "#ffffff",
    fontWeight: "600",
  },
  divider: {
    height: 1,
    backgroundColor: "#232a36",
    marginVertical: 6,
  },
});
