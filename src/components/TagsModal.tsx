import { Ionicons } from "@expo/vector-icons";
import React, { useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import type { CloudTagCount } from "../lib/db";

export interface TagsModalProps {
  visible: boolean;
  tags: CloudTagCount[];
  loading: boolean;
  selectedTags: Set<string>;
  isAllSelected: boolean;
  onToggleTag: (tag: string) => void;
  onClearAll: () => void;
  onClose: () => void;
}

export default function TagsModal({
  visible,
  tags,
  loading,
  selectedTags,
  isAllSelected,
  onToggleTag,
  onClearAll,
  onClose,
}: TagsModalProps) {
  const { height: screenHeight } = useWindowDimensions();
  const [filter, setFilter] = useState("");

  const handleClose = () => {
    setFilter("");
    onClose();
  };

  const filteredTags = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return tags;
    return tags.filter((item) => item.tag.toLowerCase().includes(q));
  }, [tags, filter]);

  const maxCardHeight = Math.round(screenHeight * 0.78);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={handleClose}
    >
      <View style={styles.overlay}>
        <Pressable style={StyleSheet.absoluteFill} onPress={handleClose} />
        <View style={[styles.card, { maxHeight: maxCardHeight }]}>
          <View style={styles.header}>
            <Text style={styles.title}>Все теги ({tags.length})</Text>
            <Pressable onPress={handleClose} hitSlop={8} style={styles.closeBtn}>
              <Ionicons name="close" size={20} color="#a5b1c2" />
            </Pressable>
          </View>

          <View style={styles.searchWrap}>
            <Ionicons name="search" size={16} color="#6b7688" />
            <TextInput
              style={styles.searchInput}
              value={filter}
              onChangeText={setFilter}
              placeholder="Найти тег..."
              placeholderTextColor="#6b7688"
              autoCapitalize="none"
              autoCorrect={false}
            />
            {filter.length > 0 ? (
              <Pressable onPress={() => setFilter("")} hitSlop={8}>
                <Ionicons name="close-circle" size={16} color="#6b7688" />
              </Pressable>
            ) : null}
          </View>

          {loading && tags.length === 0 ? (
            <View style={styles.centerBox}>
              <ActivityIndicator size="small" color="#4ea1ff" />
            </View>
          ) : (
            <FlatList
              data={filteredTags}
              keyExtractor={(item) => item.tag}
              keyboardShouldPersistTaps="handled"
              style={styles.list}
              renderItem={({ item }) => {
                const active = selectedTags.has(item.tag.toLowerCase());
                return (
                  <Pressable
                    style={[styles.row, active && styles.rowActive]}
                    onPress={() => onToggleTag(item.tag)}
                  >
                    <View style={styles.rowLeft}>
                      <Ionicons
                        name={active ? "checkbox" : "square-outline"}
                        size={18}
                        color={active ? "#4ea1ff" : "#6b7688"}
                      />
                      <Text
                        style={[styles.tagText, active && styles.tagTextActive]}
                        numberOfLines={1}
                      >
                        {item.tag}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.countBadge,
                        active && styles.countBadgeActive,
                      ]}
                    >
                      <Text
                        style={[
                          styles.countText,
                          active && styles.countTextActive,
                        ]}
                      >
                        {item.count}
                      </Text>
                    </View>
                  </Pressable>
                );
              }}
              ListEmptyComponent={
                <Text style={styles.emptyText}>
                  {tags.length === 0
                    ? "Тегов пока нет."
                    : "Ничего не найдено."}
                </Text>
              }
            />

          )}

          <View style={styles.footer}>
            {!isAllSelected ? (
              <Pressable style={styles.resetBtn} onPress={onClearAll}>
                <Text style={styles.resetBtnText}>Сбросить</Text>
              </Pressable>
            ) : (
              <View />
            )}
            <Pressable style={styles.doneBtn} onPress={onClose}>
              <Text style={styles.doneBtnText}>Готово</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.72)",
    justifyContent: "center",
    alignItems: "center",
    padding: 20,
  },
  card: {
    width: "100%",
    maxWidth: 400,
    backgroundColor: "#161c26",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#263040",
    overflow: "hidden",
    elevation: 12,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#232a36",
  },
  title: {
    color: "#f0f4f8",
    fontSize: 16,
    fontWeight: "700",
  },
  closeBtn: {
    padding: 4,
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "#0e1116",
    borderRadius: 8,
    marginHorizontal: 12,
    marginTop: 10,
    marginBottom: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: "#232a36",
  },
  searchInput: {
    flex: 1,
    color: "#f0f4f8",
    fontSize: 14,
    padding: 0,
  },
  list: {
    flexGrow: 0,
  },
  centerBox: {
    paddingVertical: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: "#1b222e",
    gap: 10,
  },
  rowActive: {
    backgroundColor: "rgba(78, 161, 255, 0.12)",
  },
  rowLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
  },
  tagText: {
    color: "#e1e7ef",
    fontSize: 14,
    flexShrink: 1,
  },
  tagTextActive: {
    color: "#ffffff",
    fontWeight: "600",
  },
  countBadge: {
    backgroundColor: "#1e2633",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
  },
  countBadgeActive: {
    backgroundColor: "rgba(78, 161, 255, 0.25)",
  },
  countText: {
    color: "#8a96a8",
    fontSize: 12,
    fontWeight: "600",
  },
  countTextActive: {
    color: "#7cc4ff",
  },
  emptyText: {
    color: "#8a96a8",
    textAlign: "center",
    paddingVertical: 24,
    fontSize: 13,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: "#232a36",
    backgroundColor: "#141820",
  },
  resetBtn: {
    backgroundColor: "#263040",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  resetBtnText: {
    color: "#e1e7ef",
    fontSize: 13,
    fontWeight: "600",
  },
  doneBtn: {
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
  },
  doneBtnText: {
    color: "#fff",
    fontSize: 13,
    fontWeight: "600",
  },
});
